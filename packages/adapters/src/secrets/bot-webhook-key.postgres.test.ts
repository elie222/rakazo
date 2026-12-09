import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadOwnWebhookKey, storeBotWebhookKey } from "../routines/routine-triggers.js";
import { EncryptedSecretStore } from "./secrets.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("a bot's own webhook key for secret_request (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `webhook-key-${randomUUID()}@rakazo.test`;
  const secretStore = new EncryptedSecretStore("test-only-encryption-key");
  const signal = new AbortController().signal;
  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provisioned = await runAsSystem("webhook key fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const { userId, spaceId, botId, threadId } = provisioned;
    identity = { userId, spaceId, botId, threadId };
  });
  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("resolves only for the owner's run of the same bot while a webhook routine is on", async () => {
    const { spaceId, userId, botId } = identity;
    const deps = { prisma: system, secretStore };
    const key = await storeBotWebhookKey(
      deps,
      { id: botId, spaceId, userId },
      {
        operationId: "test",
        traceId: "test",
        spaceId,
        userId,
        botId,
        signal,
      },
      { replace: false },
    );
    expect(key).toEqual(expect.any(String));
    const scope = { spaceId, userId, botId };
    // A key alone is not enough: no routine of this bot takes webhooks yet.
    await expect(loadOwnWebhookKey(deps, scope, signal)).resolves.toBeNull();

    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "Inbound mail",
        prompt: "Handle the delivery",
        crons: [],
        active: true,
        webhookEnabled: true,
      },
    });
    await expect(loadOwnWebhookKey(deps, scope, signal)).resolves.toBe(key);

    const other = await system.bot.create({
      data: { spaceId, userId, name: "Other", color: "#000000" },
    });
    await expect(
      loadOwnWebhookKey(deps, { ...scope, botId: other.id }, signal),
    ).resolves.toBeNull();
    await expect(
      loadOwnWebhookKey(deps, { ...scope, userId: randomUUID() }, signal),
    ).resolves.toBeNull();

    await system.routine.update({ where: { id: routine.id }, data: { active: false } });
    await expect(loadOwnWebhookKey(deps, scope, signal)).resolves.toBeNull();
    await system.bot.delete({ where: { id: other.id } });
  });
});
