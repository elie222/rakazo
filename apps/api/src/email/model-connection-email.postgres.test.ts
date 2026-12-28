import type { BackgroundJob, BackgroundJobPayloads } from "@rakazo/adapter-kit";
import {
  BillingEmulator,
  createLifecycleEmailSender,
  EmailEmulator,
  GooglePlayBillingProvider,
  GooglePlayEmulator,
  LIFECYCLE_EMAIL_GAP_MS,
} from "@rakazo/adapters";
import { writeEmailCopyDir } from "@rakazo/auth/test-email-copy";
import type { Actor } from "@rakazo/contracts";
import { LIFECYCLE_EMAIL_KINDS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  billingAccountForOrganization,
  billingConfiguration,
  claimProductEmail,
  createDb,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createBillingService } from "../billing/billing.js";
import {
  AGENT_IMPORT_EMAIL_DELAY_MS,
  lifecycleEmailScheduler,
  MODEL_CONNECTION_EMAIL_DELAY_MS,
} from "./lifecycle-email.js";

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
const WEB_ORIGIN = "https://app.example.test";
type LifecycleJob = BackgroundJobPayloads["email.lifecycle"];
const { plans: PLANS } = billingConfiguration()!;
const STARTER_MICROS = BigInt(PLANS.trial.includedCreditCents) * 10_000n;
const PLAN_CREDIT_MICROS = BigInt(PLANS.standard.includedCreditCents) * 10_000n;

dbTests("model connection email", () => {
  const stamp = `connect-${process.pid}-${Date.now()}`;
  const ids: string[] = [];
  const provider = new BillingEmulator({ modelCredits: true, namespace: stamp });
  const play = new GooglePlayEmulator();
  const email = new EmailEmulator();
  const queued: BackgroundJob[] = [];
  const jobs = {
    enqueue: async (job: BackgroundJob) => {
      queued.push(job);
    },
  };
  const capture = vi.fn();
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let billing: ReturnType<typeof createBillingService>;
  let send: (job: LifecycleJob) => Promise<void>;

  const copyDir = writeEmailCopyDir({
    "model-credit": true,
    "agent-import": true,
    services: true,
  });
  beforeEach(() => {
    vi.stubEnv("EMAIL_COPY_DIR", copyDir);
  });

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
    billing = createBillingService({
      prisma,
      provider,
      stores: [new GooglePlayBillingProvider(play.config())],
      webOrigin: WEB_ORIGIN,
      scheduleLifecycleEmail: lifecycleEmailScheduler({
        kinds: LIFECYCLE_EMAIL_KINDS,
        prisma,
        jobs,
        webOrigin: WEB_ORIGIN,
        origin: WEB_ORIGIN,
        secret: "test-auth-secret-at-least-32-characters",
      }),
    });
    send = createLifecycleEmailSender({
      kinds: LIFECYCLE_EMAIL_KINDS,
      prisma,
      email,
      jobs,
      analytics: { capture, setPersonProperties: vi.fn(), flush: async () => {} },
    });
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function createOwner(label: string) {
    const id = `${stamp}-${label}`;
    ids.push(id);
    const actor: Actor = {
      userId: id,
      spaceId: id,
      email: `${id}@example.test`,
      isDeploymentOwner: false,
    };
    const createdAt = new Date();
    await prisma.user.create({
      data: { id, name: "Alex", email: actor.email, emailVerified: true },
    });
    await prisma.organization.create({ data: { id, name: "Example", slug: id, createdAt } });
    await prisma.space.create({
      data: { id, organizationId: id, name: "Personal", isDefault: true },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt },
    });
    return { id, actor };
  }

  /** An owner whose legacy BYOK-only plan just started, and the jobs that start queued. */
  async function subscriber(label: string, service = billing, trial = false, unified = false) {
    const { id, actor } = await createOwner(label);
    const before = queued.length;
    await service.selectFunding(actor, "byok");
    const customer = (await billingAccountForOrganization(prisma, id))!.customerId;
    const subscriptionId = provider.completeByokCheckout(customer);
    if (!unified) {
      const sub = provider.subscriptions.find((s) => s.subscriptionId === subscriptionId);
      if (sub) sub.byokPriceCents = 1500;
    }
    if (!trial) provider.setStatus(customer, "active");
    await service.sync(customer);
    const [job, importJob] = queued.slice(before);
    return {
      id,
      actor,
      customer,
      job: job?.payload as LifecycleJob,
      importJob: importJob?.payload as LifecycleJob,
    };
  }

  const PLAN_ALLOWANCE_MICROS = 0n;
  const sentTo = (id: string) =>
    email.sent.filter((message) => message.to === `${id}@example.test`);
  const claims = (id: string) => prisma.emailSend.count({ where: { userId: id } });
  const balance = async (id: string) =>
    (await prisma.modelCreditAccount.findUnique({ where: { organizationId: id } }))
      ?.balanceMicros ?? 0n;

  it("queues onboarding once when a pending Play purchase becomes paid without a trial", async () => {
    const { id, actor } = await createOwner("play");
    const before = queued.length;
    const { accountId } = await billing.startStorePurchase(actor);
    play.buy("purchase", { accountId });
    play.update("purchase", { subscriptionState: "SUBSCRIPTION_STATE_PENDING" });
    await billing.verifyStorePurchase(actor, "purchase");
    expect(queued).toHaveLength(before);

    play.update("purchase", { subscriptionState: "SUBSCRIPTION_STATE_ACTIVE" });
    await billing.syncStorePurchase("purchase");
    await billing.verifyStorePurchase(actor, "purchase");
    const added = queued.slice(before);
    expect(added).toMatchObject([
      { payload: { kind: "model-credit", organizationId: id, userId: id } },
      { payload: { kind: "agent-import", organizationId: id, userId: id } },
    ]);
    expect(await balance(id)).toBe(0n);
    await send(added[0]!.payload as LifecycleJob);
    expect(await balance(id)).toBe(STARTER_MICROS);
  });

  it("queues one job a day after an own-key plan starts, grants the credit and mails it once", async () => {
    const before = queued.length;
    const startedAt = Date.now();
    const { id, customer, job } = await subscriber("once");
    // A later sync of the same subscription is not another start.
    await billing.sync(customer);
    const added = queued.slice(before);
    expect(added).toHaveLength(2);
    expect(added[0]).toMatchObject({
      name: "email.lifecycle",
      replaceKey: `email.lifecycle:model-credit:${id}:${id}`,
      queueName: `email.lifecycle:${id}`,
      payload: { kind: "model-credit", organizationId: id, userId: id },
    });
    const dueIn = added[0]!.availableAt!.getTime() - startedAt;
    expect(dueIn).toBeGreaterThanOrEqual(MODEL_CONNECTION_EMAIL_DELAY_MS);
    expect(dueIn).toBeLessThan(MODEL_CONNECTION_EMAIL_DELAY_MS + 60_000);

    await Promise.all([send(job), send(job)]);
    await send(job);

    const [message, ...extra] = sentTo(id);
    expect(extra).toHaveLength(0);
    expect(await balance(id)).toBe(PLAN_ALLOWANCE_MICROS + STARTER_MICROS);
    expect(message!.subject).toBe("Test subject");
    expect(message!.text).toContain(`${WEB_ORIGIN}/app`);
    expect(message!.text).toContain(`${WEB_ORIGIN}/sign-in?next=%2Fonboarding%2Fmodel`);
    expect(message!.headers).toEqual({
      "List-Unsubscribe": expect.stringContaining(
        `${WEB_ORIGIN}/api/v1/email/unsubscribe?user=${id}&token=`,
      ),
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(capture.mock.calls.filter(([userId]) => userId === id)).toEqual([
      [id, { name: "model_credit_granted" }],
      [id, { name: "lifecycle_email_sent", email: "model-credit" }],
    ]);
  });

  it("skips the reminder after the trial owner has tried the starter credits", async () => {
    const { id, job } = await subscriber("tried", billing, true);
    expect(await balance(id)).toBe(STARTER_MICROS);
    await prisma.modelCreditLot.updateMany({
      where: { organizationId: id },
      data: { usedMicros: 1n, availableMicros: 1_999_999n },
    });
    await send(job);
    expect(sentTo(id)).toHaveLength(0);
  });

  it("skips scheduling and sending the model-credit email for unified AI-included plans", async () => {
    const before = queued.length;
    const { id } = await subscriber("unified-plan", billing, false, true);
    const added = queued.slice(before);
    expect(added.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ kind: "agent-import", organizationId: id, userId: id }),
    ]);

    await send({
      kind: "model-credit",
      organizationId: id,
      userId: id,
      message: { subject: "Test", text: "Test", html: "<p>Test</p>" },
    });
    expect(sentTo(id)).toHaveLength(0);
    expect(await balance(id)).toBe(PLAN_CREDIT_MICROS);
  });

  it("drops the job once the owner has connected a model", async () => {
    const { id, job } = await subscriber("connected");
    await prisma.userModelCredential.create({
      data: { userId: id, provider: "example-provider", label: "Key", secretId: `${id}-secret` },
    });
    await send(job);
    expect(sentTo(id)).toHaveLength(0);
    expect(await claims(id)).toBe(0);
    expect(await balance(id)).toBe(PLAN_ALLOWANCE_MICROS);
  });

  it("drops the job once a model is connected for the whole organization", async () => {
    const { id, job } = await subscriber("organization-connected");
    await prisma.organizationModelConnection.create({
      data: {
        organizationId: id,
        provider: "example-provider",
        modelId: "example-model",
        label: "Shared",
        secretId: `${id}-secret`,
        ciphertext: "fake-ciphertext",
      },
    });
    await send(job);
    expect(sentTo(id)).toHaveLength(0);
    expect(await balance(id)).toBe(PLAN_ALLOWANCE_MICROS);
  });

  it.each(["canceled", "unpaid"] as const)("drops the job when the plan is %s", async (status) => {
    const { id, customer, job } = await subscriber(`ended-${status}`);
    provider.setStatus(customer, status);
    await billing.sync(customer);
    await send(job);
    expect(sentTo(id)).toHaveLength(0);
    expect(await claims(id)).toBe(0);
    expect(await balance(id)).toBe(PLAN_ALLOWANCE_MICROS);
  });

  it("sends nothing, and grants nothing, to an owner who was given the credit before", async () => {
    const { id, job } = await subscriber("granted-before");
    await prisma.user.update({ where: { id }, data: { modelCreditGrantedAt: new Date() } });
    await send(job);
    expect(sentTo(id)).toHaveLength(0);
    expect(await claims(id)).toBe(0);
    expect(await balance(id)).toBe(PLAN_ALLOWANCE_MICROS);
  });

  it("drops the job for an organization that runs on hosted credits", async () => {
    const chose = await subscriber("credits-mode");
    await prisma.modelCreditAccount.upsert({
      where: { organizationId: chose.id },
      create: { organizationId: chose.id, mode: "credits" },
      update: { mode: "credits" },
    });
    const funded = await subscriber("credits-balance");
    await prisma.modelCreditAccount.upsert({
      where: { organizationId: funded.id },
      create: { organizationId: funded.id, balanceMicros: 1n },
      update: { mode: null, balanceMicros: 1n },
    });
    await send(chose.job);
    await send(funded.job);
    expect([...sentTo(chose.id), ...sentTo(funded.id)]).toHaveLength(0);
    expect(await balance(chose.id)).toBe(PLAN_ALLOWANCE_MICROS);
    expect(await balance(funded.id)).toBe(1n);
  });

  it("still grants and mails an own-key organization that kept a credit balance", async () => {
    const { id, job } = await subscriber("own-key-balance");
    await prisma.modelCreditAccount.upsert({
      where: { organizationId: id },
      create: { organizationId: id, mode: "byok", balanceMicros: 1n },
      update: { mode: "byok", balanceMicros: 1n },
    });
    await send(job);
    expect(sentTo(id)).toHaveLength(1);
    expect(await balance(id)).toBe(STARTER_MICROS + 1n);
  });

  it("writes only to a verified, active owner who has not opted out, of an organization that is staying", async () => {
    const optedOut = await subscriber("opted-out");
    await prisma.user.update({
      where: { id: optedOut.id },
      data: { marketingEmailOptOutAt: new Date() },
    });
    const unverified = await subscriber("unverified");
    await prisma.user.update({ where: { id: unverified.id }, data: { emailVerified: false } });
    const deactivated = await subscriber("deactivated");
    await prisma.user.update({
      where: { id: deactivated.id },
      data: { deactivatedAt: new Date() },
    });
    const demoted = await subscriber("demoted");
    await prisma.member.update({ where: { id: demoted.id }, data: { role: "member" } });
    const guest = await subscriber("guest");
    await prisma.member.update({ where: { id: guest.id }, data: { role: "guest" } });
    const deleting = await subscriber("deleting");
    await prisma.space.update({ where: { id: deleting.id }, data: { deletingAt: new Date() } });
    const deleted = await subscriber("deleted");
    await prisma.organization.delete({ where: { id: deleted.id } });

    const dropped = [optedOut, unverified, deactivated, demoted, guest, deleting, deleted];
    for (const { job } of dropped) await send(job);
    expect(dropped.flatMap(({ id }) => sentTo(id))).toHaveLength(0);
  });

  it("moves a mail that falls within a day of the person's last one to the end of that day", async () => {
    const { id, job } = await subscriber("gap");
    const lastSentAt = new Date(Date.now() - 60 * 60 * 1000);
    await prisma.emailSend.create({
      data: { userId: id, kind: "another-kind", sentAt: lastSentAt },
    });
    const before = queued.length;
    await send(job);
    expect(sentTo(id)).toHaveLength(0);
    expect(queued.slice(before)).toEqual([
      expect.objectContaining({
        name: "email.lifecycle",
        payload: job,
        replaceKey: `email.lifecycle:model-credit:${id}:${id}`,
        availableAt: new Date(lastSentAt.getTime() + LIFECYCLE_EMAIL_GAP_MS),
      }),
    ]);

    await prisma.emailSend.updateMany({
      where: { userId: id },
      data: { sentAt: new Date(Date.now() - LIFECYCLE_EMAIL_GAP_MS - 1000) },
    });
    await send(job);
    expect(sentTo(id)).toHaveLength(1);
    // The credit came with the first try; the mail that announces it followed after the gap.
    expect(await balance(id)).toBe(PLAN_ALLOWANCE_MICROS + STARTER_MICROS);
  });

  it("lets only one of two different mails racing for the same person through", async () => {
    const { id } = await subscriber("race");
    const claims = await Promise.all(
      ["first-kind", "second-kind"].map((kind) =>
        claimProductEmail(db.prisma, { userId: id, kind }, LIFECYCLE_EMAIL_GAP_MS),
      ),
    );
    expect(claims.filter((claim) => claim === "claimed")).toHaveLength(1);
    expect(claims.filter((claim) => typeof claim === "object")).toHaveLength(1);
  });

  it("never repeats a mail whose delivery failed after it was claimed", async () => {
    const { id, job } = await subscriber("failed");
    email.failNextSends(1);
    await send(job);
    await send(job);
    expect(sentTo(id)).toHaveLength(0);
    expect(await claims(id)).toBe(1);
    expect(capture.mock.calls.filter(([userId]) => userId === id)).toEqual([
      [id, { name: "model_credit_granted" }],
    ]);
  });

  it("queues the import mail two days after any plan starts and sends it once", async () => {
    const before = queued.length;
    const startedAt = Date.now();
    const { id, importJob } = await subscriber("import");
    const added = queued.slice(before);
    expect(added[1]).toMatchObject({
      name: "email.lifecycle",
      replaceKey: `email.lifecycle:agent-import:${id}:${id}`,
      payload: { kind: "agent-import", organizationId: id, userId: id },
    });
    const dueIn = added[1]!.availableAt!.getTime() - startedAt;
    expect(dueIn).toBeGreaterThanOrEqual(AGENT_IMPORT_EMAIL_DELAY_MS);
    expect(dueIn).toBeLessThan(AGENT_IMPORT_EMAIL_DELAY_MS + 60_000);

    await send(importJob);
    await send(importJob);
    const [message, ...extra] = sentTo(id);
    expect(extra).toHaveLength(0);
    expect(message!.subject).toBe("Test subject");
    expect(message!.text).toContain(`${WEB_ORIGIN}/sign-in?next=%2Fapp%3Fimport`);
  });

  it("holds the import mail back a day when the model mail has just gone out", async () => {
    const { id, job, importJob } = await subscriber("import-after-model");
    await send(job);
    const before = queued.length;
    await send(importJob);
    expect(sentTo(id)).toHaveLength(1);
    expect(queued.slice(before)).toEqual([
      expect.objectContaining({ name: "email.lifecycle", payload: importJob }),
    ]);
  });

  it("drops the import mail once the owner has imported an agent, or the plan has ended", async () => {
    const imported = await subscriber("import-done");
    const bot = await prisma.bot.create({
      data: { spaceId: imported.id, userId: imported.id, name: "Bramble", color: "ink" },
    });
    await prisma.agentImport.create({
      data: {
        spaceId: imported.id,
        userId: imported.id,
        botId: bot.id,
        source: "document",
        created: {},
      },
    });
    const ended = await subscriber("import-ended");
    provider.setStatus(ended.customer, "canceled");
    await billing.sync(ended.customer);
    await send(imported.importJob);
    await send(ended.importJob);
    expect([...sentTo(imported.id), ...sentTo(ended.id)]).toHaveLength(0);
  });

  it("offers services once to an owner without a plan, never after they opt out", async () => {
    const job = (id: string): LifecycleJob => ({
      kind: "services",
      organizationId: id,
      userId: id,
      // Text only: the template has no HTML part.
      message: { subject: "Test subject", text: "Test" },
    });
    const { id } = await createOwner("services");
    await send(job(id));
    await send(job(id));
    expect(sentTo(id)).toHaveLength(1);

    const optedOut = await createOwner("services-opted-out");
    await prisma.user.update({
      where: { id: optedOut.id },
      data: { marketingEmailOptOutAt: new Date() },
    });
    await send(job(optedOut.id));
    expect(sentTo(optedOut.id)).toHaveLength(0);
  });

  it("queues nothing where account mail is not configured", async () => {
    const withoutMail = createBillingService({ prisma, provider, webOrigin: WEB_ORIGIN });
    const before = queued.length;
    const { job } = await subscriber("no-mail", withoutMail);
    expect(job).toBeUndefined();
    expect(queued).toHaveLength(before);
  });

  it("neither queues nor sends an email whose copy is off", async () => {
    const importOnly = createBillingService({
      prisma,
      provider,
      webOrigin: WEB_ORIGIN,
      scheduleLifecycleEmail: lifecycleEmailScheduler({
        kinds: ["agent-import"],
        prisma,
        jobs,
        webOrigin: WEB_ORIGIN,
        origin: WEB_ORIGIN,
        secret: "test-auth-secret-at-least-32-characters",
      }),
    });
    const before = queued.length;
    await subscriber("copy-off", importOnly);
    expect(queued.slice(before).map((queuedJob) => queuedJob.payload)).toEqual([
      expect.objectContaining({ kind: "agent-import" }),
    ]);

    const { id, job: connectJob } = await subscriber("copy-off-send");
    const importSender = createLifecycleEmailSender({
      kinds: ["agent-import"],
      prisma,
      email,
      jobs,
    });
    await importSender(connectJob);
    expect(sentTo(id)).toHaveLength(0);
    expect(await balance(id)).toBe(PLAN_ALLOWANCE_MICROS);
  });
});
