import { createHash, randomInt } from "node:crypto";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import { reserveRunModelDispatch } from "./run-model-dispatch.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

describePostgres("single outbound model dispatch (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  const address = `+1555${randomInt(1_000_000, 10_000_000)}`;
  const selection = {
    provider: "fixture-provider",
    modelId: "fixture-model",
  };
  const recipient = (use: "model" | "voice", provider: string, endpoint = "") =>
    createHash("sha256")
      .update(JSON.stringify([use, provider, endpoint]))
      .digest("hex");
  const modelRecipient = recipient("model", selection.provider);
  type Pin = Parameters<typeof reserveRunModelDispatch>[1];

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    identity = await provisionMessagingIdentity(system, { provider: "sendblue", address });
    await system.aiDataConsent.create({
      data: {
        userId: identity.userId,
        spaceId: identity.spaceId,
        recipientKey: modelRecipient,
        version: AI_DISCLOSURE_VERSION,
      },
    });
  });

  afterAll(async () => {
    try {
      if (identity) {
        await system.messagingIdentity.deleteMany({ where: { provider: "sendblue", address } });
        await system.organization.deleteMany({ where: { id: identity.spaceId } });
        await system.user.deleteMany({ where: { id: identity.userId } });
      }
    } finally {
      try {
        await db?.prisma.$disconnect();
      } finally {
        await db?.pool.end();
      }
    }
  });

  async function addSecret(userId: string) {
    return system.secret.create({
      data: { userId, kind: "model", ciphertext: "fixture-only" },
    });
  }

  async function run(account?: Pick<Pin, "credentialId" | "secretId">): Promise<Pin> {
    const { spaceId, botId, threadId, userId } = identity;
    const scope = { spaceId, botId, threadId, userId };
    if (!account) {
      const { id: secretId } = await addSecret(userId);
      const { id: credentialId } = await system.userModelCredential.create({
        data: { provider: selection.provider, label: "Fixture account", userId, secretId },
      });
      account = { credentialId, secretId };
    }
    const task = await system.task.create({
      data: { ...scope, prompt: "Fixture", status: "running" },
    });
    const { id } = await system.run.create({
      data: {
        ...scope,
        taskId: task.id,
        status: "running",
        trigger: "user",
        leaseOwner: "worker-a",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        modelPinned: true,
        modelProvider: selection.provider,
        modelId: selection.modelId,
        modelCredentialId: account.credentialId,
      },
    });
    return { ...selection, ...account, runId: id, userId, spaceId, workerId: "worker-a", fence: 1 };
  }

  async function replace(pin: Pin) {
    await system.run.update({
      where: { id: pin.runId },
      data: { leaseOwner: "worker-b", leaseFence: 2 },
    });
    return { ...pin, workerId: "worker-b", fence: 2 };
  }

  const reserve = (pin: Pin) =>
    runAsTenant({ spaceId: pin.spaceId, userId: pin.userId }, () =>
      reserveRunModelDispatch(db.prisma, pin),
    );

  async function expectDispatchBlockedBy(blocker: number) {
    // Observe a PostgreSQL lock wait rather than relying on a client-side delay.
    await expect
      .poll(
        async () => {
          const [result] = await system.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock'
              AND ${blocker}::integer = ANY(pg_blocking_pids(pid))
          ) AS waiting
        `;
          return result?.waiting;
        },
        { timeout: 4_000 },
      )
      .toBe(true);
  }

  it("lets a replacement reserve only when the old worker never spent the slot", async () => {
    const first = await run();
    const replacement = await replace(first);
    await expect(reserve(first)).resolves.toBe(false);
    await expect(reserve(replacement)).resolves.toBe(true);
  });

  it("keeps a committed reservation spent across a worker replacement without a reply", async () => {
    const first = await run();
    await expect(reserve(first)).resolves.toBe(true);
    await expect(reserve(await replace(first))).resolves.toBe(false);
  });

  it("never spends a slot for an expired lease, different credential or different Space", async () => {
    const pin = await run();
    await expect(reserve({ ...pin, credentialId: "fixture-account-b" })).resolves.toBe(false);
    await expect(reserve({ ...pin, spaceId: "fixture-different-space" })).resolves.toBe(false);
    await system.run.update({
      where: { id: pin.runId },
      data: { leaseExpiresAt: new Date(0) },
    });
    await expect(reserve(pin)).resolves.toBe(false);
    await expect(system.runModelDispatch.count({ where: { runId: pin.runId } })).resolves.toBe(0);
  });

  it("never treats an existing run without a persisted connection as implicitly pinned", async () => {
    const pin = await run();
    await system.run.update({ where: { id: pin.runId }, data: { modelCredentialId: null } });
    await expect(reserve(pin)).resolves.toBe(false);
    await expect(system.runModelDispatch.count({ where: { runId: pin.runId } })).resolves.toBe(0);
  });

  it("refuses a replaced key at the same connection without spending the slot", async () => {
    const stale = await run();
    const { id: secretId } = await addSecret(stale.userId);
    await system.userModelCredential.update({
      where: { id: stale.credentialId },
      data: { secretId },
    });
    // Leave the old secret intact: matching a still-present secret alone is not sufficient.
    await expect(reserve(stale)).resolves.toBe(false);
    await expect(system.runModelDispatch.count({ where: { runId: stale.runId } })).resolves.toBe(0);
    await expect(reserve(await run({ credentialId: stale.credentialId, secretId }))).resolves.toBe(
      true,
    );
  });

  it("waits for concurrent key rotation and does not spend a slot on the replaced key", async () => {
    const pin = await run();
    const { id: newSecretId } = await addSecret(pin.userId);
    const edited = deferred<number>();
    const commit = deferred();
    const rotation = system.$transaction(async (tx) => {
      await tx.userModelCredential.update({
        where: { id: pin.credentialId },
        data: { secretId: newSecretId },
      });
      const [backend] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      edited.resolve(backend.pid);
      await commit.promise;
    });
    void rotation.catch(edited.reject);
    let pending: Promise<boolean> | undefined;
    try {
      const blocker = await edited.promise;
      pending = reserve(pin);
      await expectDispatchBlockedBy(blocker);
      commit.resolve();
      await rotation;
      await expect(pending).resolves.toBe(false);
      await expect(system.runModelDispatch.count({ where: { runId: pin.runId } })).resolves.toBe(0);
      // The same worker and run may reserve after loading the correct current key reference.
      await expect(reserve({ ...pin, secretId: newSecretId })).resolves.toBe(true);
    } finally {
      commit.resolve();
      await Promise.allSettled([rotation, pending]);
    }
  });

  it("does not mistake a label edit for a key replacement", async () => {
    const pin = await run();
    await system.userModelCredential.update({
      where: { id: pin.credentialId },
      data: { label: "Fixture renamed" },
    });
    await expect(reserve(pin)).resolves.toBe(true);
  });

  it("does not spend a slot when current exact recipient consent is withdrawn or outdated", async () => {
    const pin = await run();
    const scope = { userId: pin.userId, spaceId: pin.spaceId };
    const where = { userId_spaceId_recipientKey: { ...scope, recipientKey: modelRecipient } };
    const adjacentKeys = [
      recipient("voice", selection.provider),
      recipient("model", "other-provider"),
      recipient("model", selection.provider, "https://fixture.invalid"),
    ];
    await system.aiDataConsent.createMany({
      data: adjacentKeys.map((recipientKey) => ({
        ...scope,
        recipientKey,
        version: AI_DISCLOSURE_VERSION,
      })),
    });
    try {
      await system.aiDataConsent.delete({ where });
      await expect(reserve(pin)).resolves.toBe(false);
      await system.aiDataConsent.create({
        data: { ...scope, recipientKey: modelRecipient, version: "obsolete-disclosure" },
      });
      await expect(reserve(pin)).resolves.toBe(false);
      await expect(system.runModelDispatch.count({ where: { runId: pin.runId } })).resolves.toBe(0);
    } finally {
      await system.aiDataConsent.upsert({
        where,
        update: { version: AI_DISCLOSURE_VERSION },
        create: { ...scope, recipientKey: modelRecipient, version: AI_DISCLOSURE_VERSION },
      });
      await system.aiDataConsent.deleteMany({
        where: { ...scope, recipientKey: { in: adjacentKeys } },
      });
    }
    await expect(reserve(pin)).resolves.toBe(true);
  });

  it("waits for an in-flight consent change and rechecks the committed version", async () => {
    const pin = await run();
    const where = {
      userId_spaceId_recipientKey: {
        userId: pin.userId,
        spaceId: pin.spaceId,
        recipientKey: modelRecipient,
      },
    };
    const edited = deferred<number>();
    const commit = deferred();
    const change = system.$transaction(async (tx) => {
      await tx.aiDataConsent.update({ where, data: { version: "superseded-disclosure" } });
      const [backend] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      edited.resolve(backend.pid);
      await commit.promise;
    });
    void change.catch(edited.reject);
    let pending: Promise<boolean> | undefined;
    try {
      const blocker = await edited.promise;
      pending = reserve(pin);
      await expectDispatchBlockedBy(blocker);
      commit.resolve();
      await change;
      await expect(pending).resolves.toBe(false);
      await expect(system.runModelDispatch.count({ where: { runId: pin.runId } })).resolves.toBe(0);
    } finally {
      commit.resolve();
      await Promise.allSettled([change, pending]);
      await system.aiDataConsent.update({ where, data: { version: AI_DISCLOSURE_VERSION } });
    }
  });

  it("refuses a system context even with a matching live lease and grant", async () => {
    const pin = await run();
    await expect(reserveRunModelDispatch(system, pin)).resolves.toBe(false);
    await expect(reserve(pin)).resolves.toBe(true);
  });

  it("allows only one concurrent reservation on the same valid lease", async () => {
    const pin = await run();
    const slots = await Promise.all([reserve(pin), reserve(pin)]);
    expect(slots.sort()).toEqual([false, true]);
  });
});
