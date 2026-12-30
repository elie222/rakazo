import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrganizationWithDefaultSpace } from "../account/bootstrap-user.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import { sendUserMessage } from "../threads/events.js";
import { readRunSourceImage } from "./run-source-image.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

describePostgres("leased owner-DM image source (PostgreSQL)", () => {
  const userId = randomUUID();
  const spaceId = randomUUID();
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let owner: { spaceId: string; userId: string; botId: string; threadId: string };

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    await system.user.create({
      data: { id: userId, name: "Image owner", email: `${userId}@example.com` },
    });
    await createOrganizationWithDefaultSpace(system, {
      userId,
      orgId: spaceId,
      name: "Image source tests",
      slug: spaceId,
    });
    const bot = await system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Image assistant",
        color: "#112233",
        thread: { create: { spaceId, userId } },
      },
      include: { thread: true },
    });
    if (!bot.thread) throw new Error("Fixture thread missing");
    owner = { spaceId, userId, botId: bot.id, threadId: bot.thread.id };
  });

  afterAll(async () => {
    try {
      if (system) {
        await system.organization.deleteMany({ where: { id: spaceId } });
        await system.user.deleteMany({ where: { id: userId } });
      }
    } finally {
      await db?.prisma.$disconnect();
      await db?.pool.end();
    }
  });

  async function fixture(
    options: { groupUpload?: boolean; confirmation?: boolean; skipModel?: true } = {},
  ) {
    await system.run.updateMany({
      where: { threadId: owner.threadId },
      data: { status: "cancelled" },
    });
    const group = options.groupUpload
      ? await system.chatGroup.create({
          data: { spaceId: owner.spaceId, userId: owner.userId, name: "Another chat" },
          select: { id: true },
        })
      : null;
    const artifact = await system.artifact.create({
      data: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        botId: owner.botId,
        groupId: group?.id,
        name: "image.png",
        mimeType: "image/png",
        size: 32,
        hash: "b".repeat(64),
        storageKey: randomUUID(),
      },
    });
    const blocks: MessageBlock[] = [
      { kind: "text", text: "Describe the image" },
      {
        kind: "image",
        name: artifact.name,
        artifactId: artifact.id,
        mimeType: artifact.mimeType,
        ...(options.confirmation === false ? {} : { imageHandling: "confirm" }),
        ...(options.skipModel ? { skipModel: true } : {}),
      },
    ];
    const model = { provider: "fixture-provider", id: "fixture-image-model" };
    const sent = await runAsTenant(owner, () =>
      sendUserMessage(db.prisma, {
        ...owner,
        authorUserId: owner.userId,
        trigger: "user",
        blocks,
        prompt: "Describe the image",
        modelPin: { modelProvider: model.provider, modelId: model.id, thinkingLevel: null },
      }),
    );
    if (!sent.runId) throw new Error("Fixture did not start a run");
    const lease = { owner: "worker-current", fence: 2 };
    await system.run.update({
      where: { id: sent.runId },
      data: {
        status: "running",
        leaseOwner: lease.owner,
        leaseFence: lease.fence,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    return {
      sent,
      artifact,
      blocks,
      run: { ...owner, id: sent.runId, lease, model },
    };
  }

  type SourceRun = Parameters<typeof readRunSourceImage>[1];
  type SourceSnapshot = Parameters<typeof readRunSourceImage>[2];
  const readInTransaction = (run: SourceRun, expected?: SourceSnapshot) =>
    db.prisma.$transaction((tx) => readRunSourceImage(tx, run, expected));
  const read = (run: SourceRun, expected?: SourceSnapshot) =>
    runAsTenant(owner, () => readInTransaction(run, expected));

  async function waitForBlockedWriterOrReader(blocker: number) {
    await expect
      .poll(
        async () => {
          const [lock] = await system.$queryRaw<[{ waiting: boolean }]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock'
                AND ${blocker}::integer = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `;
          return lock.waiting;
        },
        { timeout: 4_000 },
      )
      .toBe(true);
  }

  it("uses the run's source, not a newer message or an unscoped client", async () => {
    const { sent, artifact, blocks, run } = await fixture();
    await runAsTenant(owner, () =>
      sendUserMessage(db.prisma, {
        ...owner,
        authorUserId: owner.userId,
        blocks: [{ kind: "text", text: "A later message" }],
        prompt: "A later message",
        trigger: "user",
        createRun: false,
      }),
    );
    await expect(read(run)).resolves.toEqual({
      source: { id: sent.messageId, blocks },
      artifact: {
        id: artifact.id,
        size: artifact.size,
        mimeType: artifact.mimeType,
        hash: artifact.hash,
        storageKey: artifact.storageKey,
      },
    });
    await expect(readInTransaction(run)).resolves.toBeNull();
    await expect(
      runAsTenant({ ...owner, userId: "another-user" }, () => readInTransaction(run)),
    ).resolves.toBeNull();
  });

  it("rechecks text and storage identity against the exact original snapshot", async () => {
    const { run, artifact, sent, blocks } = await fixture();
    const expected = await read(run);
    if (!expected) throw new Error("Fixture source missing");
    const recheck = () => read(run, expected);
    await expect(recheck()).resolves.toEqual(expected);
    await system.message.update({
      where: { id: sent.messageId },
      data: { blocks: [{ kind: "text", text: "A replacement caption" }, blocks[1]!] },
    });
    await expect(recheck()).resolves.toBeNull();
    await system.message.update({ where: { id: sent.messageId }, data: { blocks } });
    await system.artifact.update({
      where: { id: artifact.id },
      data: { storageKey: randomUUID() },
    });
    await expect(recheck()).resolves.toBeNull();
  });

  it("waits for an in-flight artifact change and refuses the previously checked digest", async () => {
    const { run, artifact } = await fixture();
    const expected = await read(run);
    if (!expected) throw new Error("Fixture source missing");
    const edited = deferred<number>();
    const commit = deferred();
    const change = system.$transaction(async (tx) => {
      await tx.artifact.update({ where: { id: artifact.id }, data: { hash: "f".repeat(64) } });
      const [backend] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      edited.resolve(backend.pid);
      await commit.promise;
    });
    void change.catch(edited.reject);
    let pending: Promise<typeof expected | null> | undefined;
    try {
      const blocker = await edited.promise;
      pending = read(run, expected);
      await waitForBlockedWriterOrReader(blocker);
      commit.resolve();
      await change;
      await expect(pending).resolves.toBeNull();
      expect((await read(run))?.artifact.hash).toBe("f".repeat(64));
    } finally {
      commit.resolve();
      await Promise.allSettled([change, pending]);
    }
  });

  it("keeps the snapshot locks with the enclosing tenant transaction", async () => {
    const { run, artifact } = await fixture();
    await expect(system.$transaction((tx) => readRunSourceImage(tx, run))).resolves.toBeNull();
    const locked = deferred<number>();
    const commit = deferred();
    const reading = runAsTenant(owner, () =>
      db.prisma.$transaction(async (tx) => {
        expect(await readRunSourceImage(tx, run)).not.toBeNull();
        const [backend] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
        locked.resolve(backend.pid);
        await commit.promise;
      }),
    );
    void reading.catch(locked.reject);
    let writing: Promise<unknown> | undefined;
    try {
      const blocker = await locked.promise;
      writing = system.artifact.update({
        where: { id: artifact.id },
        data: { hash: "a".repeat(64) },
      });
      await waitForBlockedWriterOrReader(blocker);
      commit.resolve();
      await reading;
      await writing;
    } finally {
      commit.resolve();
      await Promise.allSettled([reading, writing]);
    }
  });

  it("refuses a superseded worker and an expired lease", async () => {
    const { run } = await fixture();
    await expect(read({ ...run, lease: { ...run.lease, fence: 1 } })).resolves.toBeNull();
    await system.run.update({
      where: { id: run.id },
      data: { leaseExpiresAt: new Date(0) },
    });
    await expect(read(run)).resolves.toBeNull();
  });

  it("uses the same lease expiry in a database session outside UTC", async () => {
    const { run } = await fixture();
    const connection = new URL(databaseUrl!);
    connection.searchParams.set("options", "-c TimeZone=Pacific/Honolulu");
    const regional = createDb(connection.href);
    try {
      const load = () =>
        runAsTenant(owner, () => regional.prisma.$transaction((tx) => readRunSourceImage(tx, run)));
      const [timezone] = await regional.pool
        .query<{ zone: string }>("SELECT current_setting('TimeZone') AS zone")
        .then((result) => result.rows);
      expect(timezone?.zone).toBe("Pacific/Honolulu");
      await expect(load()).resolves.not.toBeNull();
      await system.run.update({
        where: { id: run.id },
        data: { leaseExpiresAt: new Date(Date.now() - 60_000) },
      });
      await expect(load()).resolves.toBeNull();
    } finally {
      await regional.prisma.$disconnect();
      await regional.pool.end();
    }
  });

  it("only returns a source to the pinned model", async () => {
    const { run } = await fixture();
    await expect(
      read({ ...run, model: { ...run.model, id: "different-model" } }),
    ).resolves.toBeNull();
    await system.run.update({ where: { id: run.id }, data: { modelPinned: false } });
    await expect(read(run)).resolves.toBeNull();
  });

  it("does not return a group upload even if the same owner and bot can see it", async () => {
    const { run } = await fixture({ groupUpload: true });
    await expect(read(run)).resolves.toBeNull();
  });

  it("does not treat an image without confirmation as native input", async () => {
    const { run } = await fixture({ confirmation: false });
    await expect(read(run)).resolves.toBeNull();
  });

  it("does not return an image excluded from model turns", async () => {
    const { run } = await fixture({ skipModel: true });
    await expect(read(run)).resolves.toBeNull();
  });

  it("does not take the original image after a real send has attached steering", async () => {
    const { run } = await fixture();
    const later = await runAsTenant(owner, () =>
      sendUserMessage(db.prisma, {
        ...owner,
        authorUserId: owner.userId,
        blocks: [{ kind: "text", text: "Wait, there is more" }],
        prompt: "Wait, there is more",
        trigger: "user",
      }),
    );
    expect(later.runId).toBe(run.id);
    expect(
      await system.steeringMessage.findFirst({
        where: { messageId: later.messageId, botId: owner.botId },
      }),
    ).toBeTruthy();
    await expect(read(run)).resolves.toBeNull();
  });
});
