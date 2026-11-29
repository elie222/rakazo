import { randomInt } from "node:crypto";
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
    credentialId: "fixture-account-a",
  };
  type Pin = Parameters<typeof reserveRunModelDispatch>[1];

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    identity = await provisionMessagingIdentity(system, { provider: "sendblue", address });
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

  async function run(): Promise<Pin> {
    const { spaceId, botId, threadId, userId } = identity;
    const scope = { spaceId, botId, threadId, userId };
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
        modelCredentialId: selection.credentialId,
      },
    });
    return { ...selection, runId: id, userId, spaceId, workerId: "worker-a", fence: 1 };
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

  it("allows only one concurrent reservation on the same valid lease", async () => {
    const pin = await run();
    const slots = await Promise.all([reserve(pin), reserve(pin)]);
    expect(slots.sort()).toEqual([false, true]);
  });
});
