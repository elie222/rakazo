import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_EVENT_WEBHOOK_SECRET_KIND } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppHandles } from "../app.js";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

describe.skipIf(!databaseUrl)("MCP event delivery route (PostgreSQL)", () => {
  let dataDir: string;
  let handles: AppHandles;
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  const address = `mcp-delivery-${randomUUID()}@rakazo.test`;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-mcp-delivery-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
    });
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
  });

  afterAll(async () => {
    await system?.messagingIdentity.deleteMany({ where: { address } });
    await handles?.stop();
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  // No signed-in user scopes a delivery: the route finds the subscription across tenants, then
  // checks the sender's signature with its secret. Under row-level security it would see none.
  it("finds the subscription a delivery is for, outside any user's tenant", async () => {
    const { userId, spaceId, botId } = await runAsSystem("mcp delivery fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const secret = await system.secret.create({
      data: { userId, spaceId, kind: MCP_EVENT_WEBHOOK_SECRET_KIND, ciphertext: "unused" },
    });
    const subscription = await system.mcpEventSubscription.create({
      data: {
        spaceId,
        userId,
        botId,
        serverId: "server-1",
        serverRevision: 1,
        eventName: "message.received",
        eventArguments: {},
        secretId: secret.id,
      },
    });
    try {
      const verify = (id: string) =>
        handles.app.request(`/api/v1/mcp-events/${id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "verification", challenge: "challenge-1" }),
        });
      const response = await verify(subscription.id);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ challenge: "challenge-1" });
      expect((await verify("no-such-subscription")).status).toBe(401);
    } finally {
      await system.organization.deleteMany({ where: { id: spaceId } });
      await system.user.deleteMany({ where: { id: userId } });
    }
  });
});
