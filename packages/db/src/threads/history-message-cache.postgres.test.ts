import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import { LocalKeyProvider } from "../encryption/content-keys.js";
import { createThreadMessage, loadRunHistoryMessages } from "./messages.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("xmin-keyed encrypted history cache (PostgreSQL)", () => {
  const suffix = randomUUID();
  const userId = `hist-cache-user-${suffix}`;
  const organizationId = `hist-cache-org-${suffix}`;
  const spaceId = `hist-cache-space-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId = "";
  let threadId = "";
  let runId = "";

  beforeAll(async () => {
    const db = createDb(databaseUrl!, {
      keyProvider: new LocalKeyProvider([{ id: "v1", key: randomBytes(32) }]),
      encryptContent: true,
    });
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    const fixture = asSystem(prisma);
    await fixture.user.create({
      data: { id: userId, email: `hist-cache-${suffix}@example.test`, name: "Cache Tester" },
    });
    await fixture.organization.create({
      data: {
        id: organizationId,
        name: "Cache Org",
        slug: `hist-cache-${suffix}`,
        createdAt: new Date(),
      },
    });
    await fixture.space.create({
      data: {
        id: spaceId,
        name: "Cache Space",
        createdByUserId: userId,
        organizationId,
      },
    });
    const bot = await fixture.bot.create({
      data: { spaceId, userId, name: "Cache Bot", color: "#000000" },
    });
    botId = bot.id;
    const thread = await fixture.thread.create({
      data: { spaceId, userId, botId },
    });
    threadId = thread.id;
    const run = await fixture.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId,
        prompt: "hi",
        trigger: "user",
        status: "queued",
      },
    });
    runId = run.id;

    await runAsTenant({ spaceId, userId }, async () => {
      for (let i = 0; i < 6; i++) {
        await createThreadMessage(prisma, {
          threadId,
          botId,
          role: i % 2 === 0 ? "user" : "bot",
          blocks: [{ kind: "text", text: `message-${i}` }],
          toolHistory:
            i % 2 === 1
              ? { steps: [{ tool: "t", calls: [{ arguments: `{"n":${i}}` }] }] }
              : undefined,
        });
      }
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    const fixture = asSystem(prisma);
    await fixture.space.deleteMany({ where: { id: spaceId } });
    await fixture.organization.deleteMany({ where: { id: organizationId } });
    await fixture.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("serves warm history without re-reading rows, fetches only new rows, and invalidates on UPDATE", async () => {
    const runRef = { id: runId, threadId, botId, spaceId, userId };
    await runAsTenant({ spaceId, userId }, async () => {
      const findMany = vi.spyOn(prisma.message, "findMany");
      try {
        const cold = await loadRunHistoryMessages(prisma, runRef, 20, undefined, undefined, {
          includeToolHistory: true,
        });
        expect(cold).toHaveLength(6);
        expect(findMany).toHaveBeenCalledTimes(1);

        findMany.mockClear();
        const warm = await loadRunHistoryMessages(prisma, runRef, 20, undefined, undefined, {
          includeToolHistory: true,
        });
        expect(warm.map((m) => m.id)).toEqual(cold.map((m) => m.id));
        expect(findMany).not.toHaveBeenCalled();

        // Appending 1 new message fetches only that 1 row.
        const added = await createThreadMessage(prisma, {
          threadId,
          botId,
          role: "user",
          blocks: [{ kind: "text", text: "message-6" }],
        });
        findMany.mockClear();
        const afterAppend = await loadRunHistoryMessages(prisma, runRef, 20, undefined, undefined, {
          includeToolHistory: true,
        });
        expect(afterAppend).toHaveLength(7);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany.mock.calls[0]?.[0]?.where).toMatchObject({ id: { in: [added.id] } });

        // Updating an existing message changes its xmin and immediately invalidates only that row.
        await prisma.message.update({
          where: { id: added.id },
          data: { blocks: [{ kind: "text", text: "message-6-edited" }] },
        });
        findMany.mockClear();
        const afterEdit = await loadRunHistoryMessages(prisma, runRef, 20, undefined, undefined, {
          includeToolHistory: true,
        });
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany.mock.calls[0]?.[0]?.where).toMatchObject({ id: { in: [added.id] } });
        const edited = afterEdit.find((m) => m.id === added.id);
        expect(edited?.blocks).toEqual([{ kind: "text", text: "message-6-edited" }]);
      } finally {
        findMany.mockRestore();
      }
    });
  });

  it("excludes the external transcript before applying the history limit, cold and warm", async () => {
    const runRef = { id: runId, threadId, botId, userId };
    await runAsTenant({ spaceId, userId }, async () => {
      const ordinary = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "Ordinary conversation" }],
      });
      await createThreadMessage(prisma, {
        threadId,
        role: "user",
        externalChat: true,
        blocks: [{ kind: "text", text: "External question" }],
      });
      const external = await createThreadMessage(prisma, {
        threadId,
        role: "bot",
        externalChat: true,
        blocks: [{ kind: "text", text: "External answer" }],
      });
      const reply = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "Ordinary reply" }],
        replyToMessageId: external.id,
        replyQuote: "External answer",
      });
      const read = () => loadRunHistoryMessages(prisma, runRef, 2);
      for (const history of [await read(), await read()]) {
        expect(history.map((message) => message.id)).toEqual([reply.id, ordinary.id]);
        expect(history[0]).toMatchObject({
          replyToMessageId: null,
          replyQuote: null,
          replyTo: null,
        });
      }
      expect(await prisma.message.findUnique({ where: { id: external.id } })).toMatchObject({
        blocks: [{ kind: "text", text: "External answer" }],
      });
    });
  });
});
