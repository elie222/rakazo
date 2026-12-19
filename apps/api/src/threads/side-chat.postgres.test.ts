import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  clearThread,
  createDb,
  createThreadMessage,
  IsolationError,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOwnedArtifact } from "../content/artifacts.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { sendThreadMessage } from "./thread-dispatch.js";
import { reactToThreadMessage } from "./thread-reactions.js";
import { resolveThreadTarget } from "./thread-target.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("side questions (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;

  beforeAll(() => {
    const db = createDb(databaseUrl!, { encryptContent: true });
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "test", address: `btw-${randomUUID()}` }),
    );
  });

  afterEach(async () => {
    const { spaceId, userId } = identity;
    await system.messagingIdentity.deleteMany({ where: { userId } });
    await system.organization.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: userId } });
  });

  it("isolates side messages and deletes them with their anchor", async () => {
    const { spaceId, userId, botId, threadId } = identity;
    await system.message.createMany({
      data: [
        { threadId, seq: 0, role: "user", blocks: [{ kind: "text", text: "Draft the SLA memo" }] },
        {
          threadId,
          seq: 1,
          role: "bot",
          botId,
          blocks: [{ kind: "text", text: "Here is the SLA memo draft." }],
        },
      ],
    });
    await system.message.create({
      data: {
        threadId,
        seq: 2,
        role: "user",
        blocks: [{ kind: "text", text: "This arrived after the side chat started." }],
      },
    });
    const before = await system.message.findMany({ where: { threadId }, orderBy: { seq: "asc" } });
    const eventsBefore = await system.event.count({ where: { threadId } });

    const actor = { userId, spaceId, email: "btw@example.test", isDeploymentOwner: false };
    const router = createRouter({
      prisma,
      env: { webOrigin: "http://localhost:5173", defaultProvider: "fake", defaultModel: "fake" },
    } as unknown as RouterDeps);
    const { threads } = createRouterClient(router, { context: { actor } });
    const start = { botId, messageId: before[1]!.id, clientNonce: randomUUID() };
    const side = await threads.startSideChat(start);
    expect(await threads.startSideChat(start)).toEqual(side);
    const target = { botId, sideThreadId: side.id };
    const resolved = await runAsTenant(actor, () => resolveThreadTarget(prisma, actor, target));
    expect(resolved.threadId).toBe(side.id);
    await expect(
      resolveThreadTarget(system, { ...actor, userId: "another" }, target),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      resolveThreadTarget(system, actor, { botId, sideThreadId: threadId }),
    ).rejects.toBeInstanceOf(IsolationError);
    const file = await runAsTenant(actor, () =>
      createOwnedArtifact(
        { prisma, artifacts: { put: async () => ({ id: randomUUID() }) } as never },
        actor,
        {
          botId,
          expectedThreadId: side.id,
          name: "notes.txt",
          mimeType: "text/plain",
          contentBase64: Buffer.from("notes").toString("base64"),
        },
      ),
    );
    expect(await system.artifact.findUnique({ where: { id: file.id } })).toMatchObject({
      memberUserId: userId,
    });
    const jobs = { enqueue: async () => {}, enqueueIn: async () => {} } as never;
    await runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, jobs, sandbox: {} as never, events: { notify: async () => {} } as never },
        actor,
        resolved,
        { text: "What is an SLA?", artifactIds: [file.id], clientNonce: randomUUID() },
      ),
    );
    const reply = await runAsTenant(actor, () =>
      createThreadMessage(prisma, {
        threadId: side.id,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "A service level agreement." }],
      }),
    );
    await runAsTenant(actor, () =>
      reactToThreadMessage({ prisma, jobs }, actor, resolved, {
        messageId: reply.id,
        reaction: "👍",
        clientNonce: randomUUID(),
        mayStartTurn: false,
      }),
    );
    expect(await threads.sideChats({ botId })).toEqual([
      { id: side.id, messageId: before[1]!.id, question: "What is an SLA?" },
    ]);
    expect((await threads.get(target)).messages).toHaveLength(3);
    expect(await system.run.count({ where: { threadId: side.id } })).toBe(1);
    await expect(
      system.message.findMany({ where: { threadId }, orderBy: { seq: "asc" } }),
    ).resolves.toEqual(before);
    expect(await system.event.count({ where: { threadId } })).toBe(eventsBefore);
    const cleared = await runAsTenant(actor, () =>
      clearThread(prisma, { threadId, botId, spaceId }),
    );
    expect(cleared.cancelledRunIds).toHaveLength(1);
    expect(await system.thread.findUnique({ where: { id: side.id } })).toBeNull();
    expect(await system.message.count({ where: { threadId: side.id } })).toBe(0);
  });
});
