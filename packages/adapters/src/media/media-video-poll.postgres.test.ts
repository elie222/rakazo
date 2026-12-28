import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  BackgroundJob,
  JobPublisher,
  MediaVideoJob,
} from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  billingConfiguration,
  clearThread,
  createDb,
  reconcileCreditPurchase,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createModelCreditReconciler } from "../models/credits/model-credit-reconciler.js";
import { createArtifactStore } from "../storage/artifact-store-factory.js";
import { FakeMediaGenerationProvider } from "./media-generation-provider.js";
import { generateMediaFromTool } from "./media-generation-tools.js";
import type { MediaSourceRecord } from "./media-sources.js";
import { hostedMediaBilling } from "./media-usage.js";
import { MEDIA_REFUSALS } from "./media-usage.prompt.js";
import {
  MEDIA_POLL_DEADLINE_MS,
  mediaDelivery,
  pollMediaVideo,
  reconcileMediaHold,
  reconcileMediaVideos,
} from "./media-video-poll.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

/** A provider whose remote job finishes, fails or errors when the test says so. */
class ScriptedVideoProvider extends FakeMediaGenerationProvider {
  remote: "running" | "completed" | "failed" | "error" = "running";
  submissions = 0;
  polls = 0;
  /** Runs while a check is in flight, to race it. */
  duringPoll?: () => Promise<void>;
  override async generateVideo(): Promise<MediaVideoJob> {
    this.submissions++;
    return { id: `remote-${this.submissions}`, status: "queued", progress: 0 };
  }
  override async pollVideo(id: string, context: AdapterContext): Promise<MediaVideoJob> {
    this.polls++;
    await this.duringPoll?.();
    if (this.remote === "error") throw new MediaGenerationError("provider_failure");
    if (this.remote === "completed") return super.pollVideo(id, context);
    return { id, status: this.remote };
  }
}

describePostgres("background video delivery (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const users: string[] = [];
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-media-poll-"));
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  afterAll(async () => {
    rmSync(dataDir, { recursive: true, force: true });
    if (!db) return;
    await runAsSystem("test cleanup", async () => {
      await prisma.organization.deleteMany({ where: { id: { in: users } } });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function owner() {
    const id = randomUUID();
    users.push(id);
    return runAsSystem("test fixture", async () => {
      await prisma.user.create({
        data: { id, name: "Video test", email: `${id}@example.test`, emailVerified: true },
      });
      await prisma.organization.create({
        data: { id, name: "Video test", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id, organizationId: id, name: "Video test", isDefault: true },
      });
      await prisma.member.create({
        data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
      });
      const bot = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Video test", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: bot.id },
      });

      const run = await prisma.run.create({
        data: {
          spaceId: id,
          userId: id,
          botId: bot.id,
          threadId: thread.id,
          prompt: "Make a video",
          status: "running",
          trigger: "user",
        },
      });
      return { id, bot, thread, run };
    });
  }

  async function setup() {
    const user = await owner();
    const media = new ScriptedVideoProvider();
    const enqueued: BackgroundJob[] = [];
    const queue = { down: false };
    // Each "process" gets fresh dependencies; nothing but the database survives a restart.
    const storage = { down: false };
    const process = () => {
      const artifacts = createArtifactStore(dataDir, prisma, {});
      if (storage.down)
        vi.spyOn(artifacts, "put").mockRejectedValue(new Error("storage unavailable"));
      const jobs: JobPublisher = {
        enqueue: async (job) => {
          if (queue.down) throw new Error("queue unavailable");
          enqueued.push(job);
        },
        enqueueIn: async () => undefined,
        enqueueManyIn: async () => undefined,
        cancelIn: async () => undefined,
        cancel: async () => undefined,
        close: async () => undefined,
      };
      return {
        prisma,
        jobs,
        events: { notify: vi.fn(async () => undefined) },
        artifacts,
        mediaGeneration: media,
        secretStore: { load: async () => "" },
      };
    };
    const tenant = { spaceId: user.id, userId: user.id };
    const run = {
      id: user.run.id,
      threadId: user.thread.id,
      botId: user.bot.id,
      userId: user.id,
      spaceId: user.id,
    };
    const context = () => ({
      operationId: randomUUID(),
      traceId: "test",
      spaceId: user.id,
      userId: user.id,
      botId: user.bot.id,
      signal: new AbortController().signal,
    });
    const generate = (name: "generate_image" | "generate_video", source: MediaSourceRecord) =>
      runAsTenant(tenant, () =>
        generateMediaFromTool({
          name,
          args: { prompt: "a lighthouse at dusk" },
          executionId: randomUUID(),
          provider: media,
          source,
          prisma,
          context: context(),
          run,
          threadGeneration: 0,
          billing: hostedMediaBilling(prisma, { record: source, provider: media }, run),
          ...mediaDelivery(process(), run, { providerId: media.id, operationId: "submit" }),
        }),
      );
    const image = () => generate("generate_image", { kind: "hosted" });
    const submit = async (
      ended: "completed" | "cancelled" = "completed",
      source: MediaSourceRecord = { kind: "hosted" },
    ) => {
      const result = await generate("generate_video", source);
      if (!result || !("jobId" in result) || !result.jobId) throw new Error("Submission failed");
      // The turn ends with the video still queued.
      await runAsSystem("test fixture", () =>
        prisma.run.update({ where: { id: user.run.id }, data: { status: ended } }),
      );
      return result.jobId;
    };
    /** A check made with the job's own source, as the turn that submitted it would. */
    const check = (jobId: string, source: MediaSourceRecord) =>
      runAsTenant(tenant, () =>
        generateMediaFromTool({
          name: "generate_video",
          args: { jobId },
          executionId: randomUUID(),
          recoverOnly: true,
          provider: media,
          source,
          prisma,
          context: context(),
          run,
          ...mediaDelivery(process(), run, { providerId: media.id, operationId: "check" }),
        }),
      );
    const poll = (jobId: string) => runAsTenant(tenant, () => pollMediaVideo(process(), { jobId }));
    const reconcile = () => runAsSystem("reconcile", () => reconcileMediaVideos(process()));
    const job = (jobId: string) =>
      asSystem(prisma).externalEffect.findUniqueOrThrow({ where: { id: jobId } });
    const messages = (threadId = user.thread.id) =>
      asSystem(prisma).message.findMany({ where: { threadId }, orderBy: { seq: "asc" } });
    const wakes = () =>
      asSystem(prisma).run.findMany({
        where: { threadId: user.thread.id, trigger: "media" },
        omit: { prompt: false },
      });
    const age = (jobId: string, ms: number) =>
      runAsSystem("test fixture", () =>
        prisma.externalEffect.update({
          where: { id: jobId },
          data: { createdAt: new Date(Date.now() - ms) },
        }),
      );
    // Nothing touched the job for a while, as when its scheduled poll was lost.
    const stall = (jobId: string) =>
      runAsSystem(
        "test fixture",
        () =>
          prisma.$executeRaw`UPDATE external_effects SET "updatedAt" = now() - interval '15 minutes' WHERE id = ${jobId}`,
      );
    const recovered = () => enqueued.map((job) => (job.payload as { jobId?: string }).jobId);
    const hold = (jobId: string) =>
      asSystem(prisma).billingEntry.findUnique({ where: { id: `media:${jobId}` } });
    const balance = async () =>
      (
        await asSystem(prisma).modelCreditAccount.findUniqueOrThrow({
          where: { organizationId: user.id },
        })
      ).balanceMicros;
    /** Turns on metering and gives the organization `cents` of bought credits. */
    const bill = async (cents: number) => {
      await runAsSystem("test fixture", async () => {
        await prisma.deploymentSettings.upsert({
          where: { id: "default" },
          create: { id: "default", modelCreditsEnabled: true },
          update: { modelCreditsEnabled: true },
        });
        await reconcileCreditPurchase(prisma, user.id, {
          id: `buy-${user.id}`,
          amountCents: cents,
        });
      });
    };
    const reconcileHolds = async () => {
      await runAsSystem("test fixture", () =>
        prisma.billingEntry.updateMany({
          where: { organizationId: user.id, reconciliationState: "pending" },
          data: { nextReconcileAt: new Date(Date.now() - 1_000) },
        }),
      );
      await createModelCreditReconciler({ prisma })();
    };
    return {
      user,
      media,
      enqueued,
      queue,
      age,
      stall,
      storage,
      recovered,
      submit,
      check,
      poll,
      reconcile,
      job,
      messages,
      wakes,
      tenant,
      image,
      hold,
      balance,
      bill,
      reconcileHolds,
    };
  }

  it("posts a generated video larger than the upload limit", async () => {
    const h = await setup();
    const jobId = await h.submit();
    const bytes = new Uint8Array(ATTACHMENT_MAX_BYTES + 1);
    vi.spyOn(h.media, "pollVideo").mockImplementation(async (id) => ({
      id,
      status: "completed" as const,
      output: { mimeType: "video/mp4" as const, bytes },
    }));
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_completed");
    expect((await h.messages())[0]?.blocks).toMatchObject([
      { mimeType: "video/mp4", size: bytes.length },
    ]);
  });

  it("posts a video finished after a restart to the chat that asked, once", async () => {
    const h = await setup();
    const other = await owner();
    const pin = {
      modelPinned: true,
      modelProvider: "regular",
      modelId: "custom",
      thinkingLevel: "high",
    };
    await asSystem(prisma).run.update({ where: { id: h.user.run.id }, data: pin });
    const jobId = await h.submit();
    expect(h.media.submissions).toBe(1);
    // Restart: the scheduled poll is lost, and recovery finds the job from the database alone.
    await h.stall(jobId);
    h.enqueued.length = 0;
    await h.reconcile();
    expect(h.enqueued).toContainEqual(
      expect.objectContaining({ name: "media.poll", payload: { jobId }, keepExisting: true }),
    );
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_pending");
    expect(h.enqueued.at(-1)).toMatchObject({ name: "media.poll", payload: { jobId } });

    h.media.remote = "completed";
    await Promise.all([h.poll(jobId), h.poll(jobId)]);
    await h.poll(jobId);
    await h.reconcile();

    expect(h.media.submissions).toBe(1);
    expect((await h.job(jobId)).status).toBe("media_completed");
    const posted = await h.messages();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ role: "bot", botId: h.user.bot.id, runId: h.user.run.id });
    expect(posted[0]!.blocks).toEqual([expect.objectContaining({ mimeType: "video/mp4" })]);
    expect(await h.messages(other.thread.id)).toHaveLength(0);
    const wakes = await h.wakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ delegatedFromRunId: h.user.run.id, ...pin });
    expect(wakes[0]!.prompt).toContain("finished");
    // Recovery leaves a finished job alone.
    h.enqueued.length = 0;
    await h.reconcile();
    expect(h.recovered()).not.toContain(jobId);
  });

  it("records what a video made on the owner's own key cost, with its model", async () => {
    const h = await setup();
    const source = { kind: "connection", connectionId: "connection", model: "lab/clip" } as const;
    const jobId = await h.submit("completed", source);
    h.media.remote = "completed";
    const finish = h.media.pollVideo.bind(h.media);
    vi.spyOn(h.media, "pollVideo").mockImplementation(async (id, context) => {
      const job = await finish(id, context);
      return job.status === "completed"
        ? { ...job, output: { ...job.output, costMicros: 200_000 } }
        : job;
    });
    expect(await h.check(jobId, source)).toMatchObject({ status: "completed" });
    expect(await h.check(jobId, source)).toMatchObject({ status: "completed" });
    const rows = await asSystem(prisma).usageRecord.findMany({ where: { userId: h.user.id } });
    expect(rows).toMatchObject([
      {
        operationKind: "video",
        provider: h.media.id,
        model: "lab/clip",
        costUsd: 0.2,
        costSource: "provider-reported",
        billing: "api_key",
        runId: h.user.run.id,
      },
    ]);
  });

  it("reports a failed video to the bot instead of leaving the chat empty", async () => {
    const h = await setup();
    const jobId = await h.submit();
    h.media.remote = "failed";
    await h.poll(jobId);
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_failed");
    expect(await h.messages()).toHaveLength(0);
    const wakes = await h.wakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.prompt).toContain("failed");
    expect(h.media.submissions).toBe(1);
  });

  it("reports a video failed once the connection that made it is gone", async () => {
    const h = await setup();
    const jobId = await h.submit("completed", {
      kind: "connection",
      connectionId: randomUUID(),
      model: "m",
    });
    h.media.remote = "completed";
    await h.poll(jobId);
    expect(h.media.polls).toBe(0);
    expect((await h.job(jobId)).status).toBe("media_failed");
    expect(await h.messages()).toHaveLength(0);
    expect(await h.wakes()).toHaveLength(1);
  });

  it("keeps checking through provider errors without resubmitting", async () => {
    const h = await setup();
    const jobId = await h.submit();
    h.media.remote = "error";
    h.enqueued.length = 0;
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_pending");
    expect(h.enqueued).toEqual([expect.objectContaining({ name: "media.poll" })]);
    expect(await h.wakes()).toHaveLength(0);
    h.media.remote = "completed";
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_completed");
    expect(h.media.submissions).toBe(1);
  });

  it("checks once more at the deadline, then reports a video still unfinished as failed", async () => {
    const h = await setup();
    const late = await h.submit();
    await h.age(late, MEDIA_POLL_DEADLINE_MS + 60_000);
    await h.poll(late);
    expect(h.media.polls).toBe(1);
    expect((await h.job(late)).status).toBe("media_failed");
    expect(await h.wakes()).toHaveLength(1);

    // A video that finished just before the deadline is still delivered.
    const h2 = await setup();
    const finished = await h2.submit();
    await h2.age(finished, MEDIA_POLL_DEADLINE_MS + 60_000);
    h2.media.remote = "completed";
    await h2.poll(finished);
    expect((await h2.job(finished)).status).toBe("media_completed");
    expect(await h2.messages()).toHaveLength(1);
  });

  it("retries posting a stored video past the deadline, then reports it failed", async () => {
    const h = await setup();
    const jobId = await h.submit();
    // The video was stored, but posting it keeps failing.
    await runAsSystem("test fixture", () =>
      prisma.externalEffect.update({
        where: { id: jobId },
        data: { result: { provider: h.media.id, jobId: "remote-1", artifactId: "not-posted" } },
      }),
    );
    await h.age(jobId, MEDIA_POLL_DEADLINE_MS + 60_000);
    h.enqueued.length = 0;
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_pending");
    expect(h.recovered()).toContain(jobId);
    expect(await h.wakes()).toHaveLength(0);
    await h.age(jobId, MEDIA_POLL_DEADLINE_MS + 20 * 60_000);
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_failed");
    expect(await h.wakes()).toHaveLength(1);
  });

  it("retries provider errors past the deadline before reporting the video failed", async () => {
    const h = await setup();
    const jobId = await h.submit();
    h.media.remote = "error";
    await h.age(jobId, MEDIA_POLL_DEADLINE_MS + 60_000);
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_pending");
    expect(await h.wakes()).toHaveLength(0);
    await h.age(jobId, MEDIA_POLL_DEADLINE_MS + 20 * 60_000);
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_failed");
    expect(await h.wakes()).toHaveLength(1);
  });

  it("reports a finished video that cannot be stored as failed after the deadline", async () => {
    const h = await setup();
    const jobId = await h.submit();
    h.media.remote = "completed";
    h.storage.down = true;
    await h.poll(jobId);
    // The claim is released, so later checks and the deadline can still settle it.
    expect((await h.job(jobId)).status).toBe("media_pending");
    expect(await h.messages()).toHaveLength(0);
    // Errors get the same grace past the deadline as provider errors.
    await h.age(jobId, MEDIA_POLL_DEADLINE_MS + 20 * 60_000);
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_failed");
    expect(await h.wakes()).toHaveLength(1);
  });

  it("leaves a stored image whose post failed to its own turn", async () => {
    const h = await setup();
    const image = await runAsSystem("test fixture", () =>
      prisma.externalEffect.create({
        data: {
          spaceId: h.user.id,
          runId: h.user.run.id,
          kind: "media_generation_job",
          idempotencyKey: `media:${h.user.run.id}:image`,
          status: "media_polling",
          request: { tool: "generate_image", prompt: "a lighthouse", executionId: "image" },
          result: { provider: h.media.id, artifactId: "stored-image" },
        },
      }),
    );
    await h.stall(image.id);
    h.enqueued.length = 0;
    await h.reconcile();
    expect(h.recovered()).not.toContain(image.id);
    await h.poll(image.id);
    expect((await h.job(image.id)).status).toBe("media_polling");
    expect(await h.messages()).toHaveLength(0);
    expect(await h.wakes()).toHaveLength(0);
  });

  it("holds an image's price on the credit ledger before generating and settles it at its cost", async () => {
    const h = await setup();
    const configuration = billingConfiguration()!;
    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configuration,
        kinds: { ...configuration.kinds, image: { multiple: 2 } },
      }),
    );
    await h.bill(100);
    h.media.prices.imageMicros = 40_000;
    let held: unknown;
    vi.spyOn(h.media, "generateImage").mockImplementation(async () => {
      const [job] = await asSystem(prisma).externalEffect.findMany({
        where: { runId: h.user.run.id, kind: "media_generation_job" },
      });
      held = await h.hold(job!.id);
      return {
        mimeType: "image/png",
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        costMicros: 30_000,
      };
    });
    expect(await h.image()).toMatchObject({ status: "completed" });
    expect(held).toMatchObject({ kind: "image", pending: true, amountMicros: -80_000n });
    const [job] = await asSystem(prisma).externalEffect.findMany({
      where: { runId: h.user.run.id, kind: "media_generation_job" },
    });
    expect(await h.hold(job!.id)).toMatchObject({
      pending: false,
      amountMicros: -60_000n,
      priceMultiple: 2,
      reconciliationState: "complete",
      userId: h.user.id,
      botId: h.user.bot.id,
    });
    expect(await h.balance()).toBe(1_000_000n - 60_000n);
    // Recovery that read the hold before it settled never replaces the actual charge.
    await runAsSystem("test fixture", () => reconcileMediaHold(prisma, job!.id));
    expect(await h.hold(job!.id)).toMatchObject({ amountMicros: -60_000n });
  });

  it("returns a failed image's hold to the balance", async () => {
    const h = await setup();
    await h.bill(100);
    h.media.prices.imageMicros = 40_000;
    vi.spyOn(h.media, "generateImage").mockRejectedValue(new MediaGenerationError("invalid_input"));
    expect(await h.image()).toHaveProperty("error");
    const [job] = await asSystem(prisma).externalEffect.findMany({
      where: { runId: h.user.run.id, kind: "media_generation_job" },
    });
    expect(await h.hold(job!.id)).toMatchObject({ pending: false, amountMicros: 0n });
    expect(await h.balance()).toBe(1_000_000n);
  });

  it("refuses media a trial's limit keeps from its included credits, freeing the run's slot", async () => {
    const h = await setup();
    const configuration = billingConfiguration()!;
    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configuration,
        plans: {
          ...configuration.plans,
          trial: { ...configuration.plans.trial, limits: { image: 0 } },
        },
      }),
    );
    await h.bill(0);
    await runAsSystem("test fixture", async () => {
      await prisma.billingAccount.create({
        data: { organizationId: h.user.id, customerId: `cus_${h.user.id}`, status: "trialing" },
      });
      const id = `grant:${h.user.id}`;
      await prisma.billingEntry.create({
        data: { id, source: id, organizationId: h.user.id, amountMicros: 1_500_000n },
      });
      await prisma.modelCreditAccount.update({
        where: { organizationId: h.user.id },
        data: { balanceMicros: { increment: 1_500_000n } },
      });
      await prisma.modelCreditLot.create({
        data: {
          id,
          organizationId: h.user.id,
          amountMicros: 1_500_000n,
          availableMicros: 1_500_000n,
        },
      });
    });
    h.media.prices.imageMicros = 40_000;
    const generate = vi.spyOn(h.media, "generateImage");
    expect(await h.image()).toEqual({ error: MEDIA_REFUSALS.trial });
    expect(generate).not.toHaveBeenCalled();
    expect(await asSystem(prisma).externalEffect.count({ where: { runId: h.user.run.id } })).toBe(
      0,
    );
    expect(await h.balance()).toBe(1_500_000n);
  });

  it("charges a finished video its held price and releases one that failed", async () => {
    const h = await setup();
    await h.bill(100);
    h.media.prices.videoMicros = 300_000;
    const finished = await h.submit();
    const failed = await h.submit();
    expect(await h.hold(finished)).toMatchObject({ kind: "video", pending: true });
    expect(await h.balance()).toBe(400_000n);
    h.media.remote = "failed";
    await h.poll(failed);
    expect(await h.hold(failed)).toMatchObject({ pending: false, amountMicros: 0n });
    h.media.remote = "completed";
    await h.poll(finished);
    expect(await h.hold(finished)).toMatchObject({ pending: false, amountMicros: -300_000n });
    expect(await h.balance()).toBe(700_000n);
  });

  it("releases holds whose jobs stopped, and still charges a video that finishes later", async () => {
    const h = await setup();
    await h.bill(100);
    h.media.prices.videoMicros = 300_000;
    const late = await h.submit();
    // A submission whose turn crashed before the provider answered.
    const crashed = await h.submit();
    await runAsSystem("test fixture", () =>
      prisma.externalEffect.update({
        where: { id: crashed },
        data: { status: "media_submitting", result: { provider: h.media.id } },
      }),
    );
    await h.reconcileHolds();
    // Both are still within their deadlines.
    expect(await h.hold(late)).toMatchObject({ pending: true });
    expect(await h.hold(crashed)).toMatchObject({ pending: true });
    await h.age(crashed, 11 * 60_000);
    await h.age(late, MEDIA_POLL_DEADLINE_MS + 20 * 60_000);
    await h.reconcileHolds();
    expect(await h.hold(crashed)).toMatchObject({ pending: false, amountMicros: 0n });
    expect(await h.hold(late)).toMatchObject({ pending: false, amountMicros: 0n });
    expect(await h.balance()).toBe(1_000_000n);
    h.media.remote = "completed";
    await h.poll(late);
    expect((await h.job(late)).status).toBe("media_completed");
    expect(await h.hold(late)).toMatchObject({ amountMicros: -300_000n });
    expect(await h.balance()).toBe(700_000n);
  });

  // compat-shim(after v0.46.0): a video the previous release admitted against the media allowance.
  it("charges a video submitted before the upgrade to the old allowance, never the ledger", async () => {
    const h = await setup();
    await h.bill(100);
    const job = await runAsSystem("test fixture", () =>
      prisma.externalEffect.create({
        data: {
          spaceId: h.user.id,
          runId: h.user.run.id,
          kind: "media_generation_job",
          idempotencyKey: `media:${h.user.run.id}:legacy`,
          status: "media_pending",
          request: {
            tool: "generate_video",
            prompt: "a lighthouse",
            executionId: "legacy",
            charge: { organizationId: h.user.id, micros: 300_000 },
            mediaSource: { kind: "hosted" },
            threadGeneration: 0,
          },
          result: { provider: h.media.id, jobId: "remote-legacy" },
        },
      }),
    );
    h.media.remote = "completed";
    await h.poll(job.id);
    expect((await h.job(job.id)).status).toBe("media_completed");
    expect(
      await asSystem(prisma).mediaCharge.findMany({
        where: { source: `media:${job.id}` },
        select: { amountMicros: true, kind: true },
      }),
    ).toEqual([{ amountMicros: 300_000, kind: "video" }]);
    expect(await h.hold(job.id)).toBeNull();
    expect(await h.balance()).toBe(1_000_000n);
  });

  it("still delivers when the turn that asked was stopped or closed", async () => {
    const h = await setup();
    const jobId = await h.submit("cancelled");
    h.media.remote = "completed";
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_completed");
    expect(await h.messages()).toHaveLength(1);
    expect(await h.wakes()).toHaveLength(1);
  });

  it("keeps the follow-up turn when the queue is down as the video finishes", async () => {
    const h = await setup();
    const jobId = await h.submit();
    h.media.remote = "completed";
    h.queue.down = true;
    await h.poll(jobId);
    // The turn committed with the delivery, so the run reconciler can start it later.
    expect((await h.job(jobId)).status).toBe("media_completed");
    expect(await h.wakes()).toEqual([expect.objectContaining({ status: "queued" })]);
  });

  it("never revives a video another check settled while this one was in flight", async () => {
    const h = await setup();
    const jobId = await h.submit();
    h.media.remote = "error";
    h.media.duringPoll = () =>
      runAsSystem("test fixture", async () => {
        await prisma.externalEffect.update({
          where: { id: jobId },
          data: { status: "media_failed" },
        });
      });
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_failed");
  });

  it("recovers every unfinished video, however many and however old", async () => {
    const h = await setup();
    const jobIds = [await h.submit(), await h.submit()];
    // Each run may submit two videos, so the recently checked one comes from another chat.
    const healthy = await (await setup()).submit();
    await h.age(jobIds[0]!, 3 * MEDIA_POLL_DEADLINE_MS);
    for (const jobId of jobIds) await h.stall(jobId);
    h.enqueued.length = 0;
    await h.reconcile();
    expect(h.recovered()).toEqual(expect.arrayContaining(jobIds));
    // A job checked recently still has its poll scheduled.
    expect(h.recovered()).not.toContain(healthy);
  });

  it("closes a job whose bot was archived, even one left mid-check", async () => {
    const h = await setup();
    const jobId = await h.submit();
    await runAsSystem("test fixture", async () => {
      await prisma.externalEffect.update({
        where: { id: jobId },
        data: { status: "media_polling" },
      });
      await prisma.bot.update({ where: { id: h.user.bot.id }, data: { archivedAt: new Date() } });
    });
    h.media.remote = "completed";
    await h.poll(jobId);
    expect((await h.job(jobId)).status).toBe("media_failed");
    expect(await h.messages()).toHaveLength(0);
    expect(await h.wakes()).toHaveLength(0);
  });

  it("posts nothing into a chat cleared after the video was submitted", async () => {
    const h = await setup();
    const jobId = await h.submit();
    await runAsTenant(h.tenant, () =>
      clearThread(prisma, {
        spaceId: h.user.id,
        botId: h.user.bot.id,
        threadId: h.user.thread.id,
      }),
    );
    h.media.remote = "completed";
    await h.poll(jobId);
    expect(await h.messages()).toHaveLength(0);
    expect(await h.wakes()).toHaveLength(0);
    expect(h.media.polls).toBe(0);
    h.enqueued.length = 0;
    await h.reconcile();
    expect(h.recovered()).not.toContain(jobId);
  });
});
