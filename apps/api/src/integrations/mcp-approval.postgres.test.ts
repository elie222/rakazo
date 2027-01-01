import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { removeMcpServersInTransaction } from "@rakazo/adapters";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { pollUntil } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  createDb,
  createThreadMessageInTransaction,
  IsolationError,
  runAsSystem,
  runAsTenant,
  storedMessageBlocks,
  withMcpApprovalTransaction,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { revertConnectedMcpApprovals } from "./mcp-approval.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("approving an organization MCP server's card (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const suffix = randomUUID();
  const organizationId = `mcp-approval-org-${suffix}`;
  const spaceId = `mcp-approval-space-${suffix}`;
  const askerId = `mcp-approval-asker-${suffix}`;
  const otherId = `mcp-approval-other-${suffix}`;
  const member = (userId: string): Actor => ({
    spaceId,
    userId,
    email: `${userId}@example.test`,
    isDeploymentOwner: false,
  });
  const client = (actor: Actor, jobs: { enqueue: () => Promise<void> }, database = prisma) =>
    createRouterClient(
      createRouter({
        prisma: database,
        events: { notify: vi.fn() },
        jobs,
        env: { webOrigin: "http://localhost:5173", defaultProvider: "fake", defaultModel: "fake" },
        dataDir: "/tmp/mcp-approval-db-test",
      } as unknown as RouterDeps),
      { context: { actor } },
    );

  beforeAll(() =>
    runAsSystem("mcp approval fixture", async () => {
      db = createDb(process.env.DATABASE_URL!, { encryptContent: true });
      prisma = db.prisma;
      await prisma.organization.create({
        data: { id: organizationId, name: "Team", slug: organizationId, createdAt: new Date() },
      });
      for (const [id, role] of [
        [askerId, "owner"],
        [otherId, "member"],
      ] as const) {
        await prisma.user.create({
          data: { id, name: role, email: `${id}@example.test`, emailVerified: true },
        });
        await prisma.member.create({
          data: { id, organizationId, userId: id, role, createdAt: new Date() },
        });
      }
      await prisma.space.create({
        data: {
          id: spaceId,
          organizationId,
          name: "General",
          isDefault: true,
          createdByUserId: askerId,
        },
      });
    }),
  );
  afterAll(() =>
    runAsSystem("mcp approval fixture", async () => {
      if (!prisma) return;
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: [askerId, otherId] } } });
      await prisma.$disconnect();
      await db.pool.end();
    }),
  );

  /** A group chat where the asker's run lost a server to an expired sign-in. */
  function reconnectCard(owner: "organization" | "personal" = "organization") {
    return runAsSystem("mcp approval fixture", async () => {
      const bot = await prisma.bot.create({
        data: { spaceId, userId: askerId, name: "Helper", color: "ink" },
      });
      const server = await prisma.mcpServer.create({
        data: {
          ...(owner === "personal" ? { userId: askerId, spaceId } : { organizationId }),
          slug: `tracker-${bot.id}`,
          name: "Tracker",
          transport: "streamable_http",
          endpoint: "https://mcp.tracker.example.test/mcp",
        },
      });
      await prisma.botMcpServer.create({
        data: { spaceId, userId: askerId, botId: bot.id, serverId: server.id },
      });
      const group = await prisma.chatGroup.create({
        data: {
          spaceId,
          userId: askerId,
          name: "Planning",
          members: { create: { botId: bot.id } },
          thread: { create: { spaceId, userId: askerId } },
        },
        include: { thread: true },
      });
      const chat = { botId: bot.id, serverId: server.id, threadId: group.thread!.id };
      const card = await cardFrom(chat, askerId, "pending");
      return { ...chat, cardRunId: card.runId, cardId: card.id };
    });
  }

  /** A card posted by a run `userId` started in the chat. */
  function cardFrom(
    chat: { botId: string; serverId: string; threadId: string },
    userId: string,
    status: "pending" | "dismissed" | "connected",
  ) {
    return runAsSystem("mcp approval fixture", async () => {
      const { botId, serverId, threadId } = chat;
      const run = await prisma.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          prompt: "File the bug",
          userId,
          status: "completed",
          trigger: "user",
        },
      });
      const block: MessageBlock = {
        kind: "mcp_approval",
        name: "Tracker",
        serverId,
        transport: "streamable_http",
        endpoint: "https://mcp.tracker.example.test/mcp",
        needsOAuth: true,
        status,
      };
      const card = await prisma.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId,
          botId,
          runId: run.id,
          role: "bot",
          blocks: [block],
        }),
      );
      return { id: card.id, runId: run.id };
    });
  }

  const statuses = (ids: string[]) =>
    runAsSystem("mcp approval fixture", async () => {
      const cards = await prisma.message.findMany({
        where: { id: { in: ids } },
        select: { id: true, blocks: true },
      });
      return ids.map((id) => {
        const [block] = storedMessageBlocks(cards.find((card) => card.id === id)!);
        return block?.kind === "mcp_approval" ? block.status : undefined;
      });
    });

  // A separate connection can claim only threads the writer has not locked yet.
  function unlockedThreads(ids: string[]) {
    return runAsSystem(
      "probe approval locks",
      () =>
        prisma.$queryRaw<
          { id: string }[]
        >`SELECT id FROM threads WHERE id = ANY(${ids}::text[]) FOR NO KEY UPDATE SKIP LOCKED`,
    );
  }

  it("keeps chats writable when settings approval finds only connected or teammate cards", async () => {
    const chat = await reconnectCard("personal");
    const teammate = await reconnectCard();
    await runAsSystem("mcp approval fixture", async () => {
      await prisma.message.update({
        where: { id: chat.cardId },
        data: { blocks: [{ kind: "mcp_approval", serverId: chat.serverId, status: "connected" }] },
      });
      await cardFrom({ ...chat, threadId: teammate.threadId }, otherId, "pending");
    });
    const ids = [chat.threadId, teammate.threadId];
    const writer = prisma.$extends({
      query: {
        botMcpServer: {
          async upsert({ args, query }) {
            expect(await unlockedThreads(ids)).toHaveLength(2);
            // A simultaneous settings edit must wait on the server, even with no chat writes.
            const available = await runAsSystem(
              "probe server lock",
              () =>
                prisma.$queryRaw`SELECT id FROM mcp_servers WHERE id = ${chat.serverId} FOR NO KEY UPDATE SKIP LOCKED`,
            );
            expect(available).toEqual([]);
            return query(args);
          },
        },
      },
    }) as PrismaClient;
    const actor = member(askerId);
    await runAsTenant(actor, () =>
      client(actor, { enqueue: vi.fn() }, writer).mcp.assignments.approve({
        botId: chat.botId,
        serverId: chat.serverId,
      }),
    );
  });

  it("leaves pending chats available and locks all connected chats before the first rewrite", async () => {
    const pending = await reconnectCard();
    const chats = [await reconnectCard(), await reconnectCard()];
    const teammate = await reconnectCard();
    const theirs = await cardFrom(teammate, otherId, "connected");
    const ids = [pending.threadId, teammate.threadId, ...chats.map((chat) => chat.threadId)];
    await runAsSystem("mcp approval fixture", async () => {
      for (const { cardId, serverId, cardRunId } of chats) {
        await prisma.message.update({
          where: { id: cardId },
          data: {
            runId: cardId === chats[0]?.cardId ? null : cardRunId,
            blocks: [{ kind: "mcp_approval", name: "Tracker", serverId, status: "connected" }],
          },
        });
      }
    });
    const writer = prisma.$extends({
      query: {
        message: {
          async update({ args, query }) {
            expect((await unlockedThreads(ids)).map((row) => row.id).sort()).toEqual(
              [pending.threadId, teammate.threadId].sort(),
            );
            return query(args);
          },
        },
      },
    }) as PrismaClient;
    const actor = member(askerId);
    const events = await runAsTenant(actor, () =>
      writer.$transaction((tx) =>
        revertConnectedMcpApprovals(tx, actor, [pending, teammate, ...chats]),
      ),
    );
    expect(events).toHaveLength(2);
    expect(await statuses(chats.map((chat) => chat.cardId))).toEqual(["pending", "pending"]);
    expect(await statuses([theirs.id])).toEqual(["connected"]);
  });

  it("reads only the surviving legacy card body across pages of dismissed history", async () => {
    const { serverId, threadId, cardId } = await reconnectCard();
    await runAsSystem("mcp approval fixture", async () => {
      await prisma.$executeRaw`INSERT INTO messages (id, "threadId", seq, role, blocks)
        SELECT 'closed-' || ${threadId}::text || i::text, ${threadId}, i, 'bot',
          jsonb_build_array(jsonb_build_object('kind', 'mcp_approval', 'serverId', ${serverId}::text, 'status', 'dismissed'),
            jsonb_build_object('kind', 'mcp_approval', 'serverId', 'other', 'status', 'pending'))
        FROM generate_series(1000, 1100) AS i`;
      await prisma.message.update({
        where: { id: cardId },
        data: {
          blocks: [
            { kind: "mcp_approval", serverId, status: "dismissed" },
            { kind: "mcp_approval", serverId },
          ],
        },
      });
    });
    let bodiesRead = 0;
    const writer = prisma.$extends({
      query: {
        message: {
          async findMany({ args, query }) {
            const rows = await query(args);
            if (args.select?.blocks) bodiesRead += rows.length;
            return rows;
          },
        },
      },
    }) as PrismaClient;
    const events = await runAsSystem("mcp approval fixture", () =>
      withMcpApprovalTransaction(writer, (tx) =>
        removeMcpServersInTransaction(tx, member(askerId), [
          { id: serverId, organizationId, secretId: null },
        ]),
      ),
    );
    expect(events).toHaveLength(1);
    expect(bodiesRead).toBe(1);
  });

  it("locks all plugin chats before the first dismissal and skips dismissed chats", async () => {
    const chats = [await reconnectCard(), await reconnectCard()];
    const theirs = await cardFrom(chats[0]!, otherId, "pending");
    const closed = await reconnectCard();
    await runAsSystem("mcp approval fixture", () =>
      prisma.message.update({
        where: { id: closed.cardId },
        data: {
          blocks: [{ kind: "mcp_approval", serverId: closed.serverId, status: "dismissed" }],
        },
      }),
    );
    const all = [...chats, closed];
    const writer = prisma.$extends({
      query: {
        message: {
          async update({ args, query }) {
            expect(await unlockedThreads(all.map((chat) => chat.threadId))).toEqual([
              { id: closed.threadId },
            ]);
            return query(args);
          },
        },
      },
    }) as PrismaClient;
    await runAsSystem("mcp approval fixture", () =>
      writer.$transaction((tx) =>
        removeMcpServersInTransaction(
          tx,
          member(askerId),
          all.map(({ serverId }) => ({
            id: serverId,
            organizationId,
            secretId: null,
          })),
        ),
      ),
    );
    expect(await statuses(chats.map((chat) => chat.cardId))).toEqual(["dismissed", "dismissed"]);
    expect(await statuses([theirs.id])).toEqual(["dismissed"]);
  });

  it("commits assignment removal and repaints surviving cards when retention deletes the first page", async () => {
    const { botId, serverId, cardId, cardRunId, threadId } = await reconnectCard();
    const first = `0-${botId}`;
    await runAsSystem("mcp approval fixture", async () => {
      await prisma.thread.create({ data: { id: first, botId, spaceId, userId: askerId } });
      await prisma.message.update({
        where: { id: cardId },
        data: {
          blocks: [{ kind: "mcp_approval", name: "Tracker", serverId, status: "connected" }],
        },
      });
      // Legacy plaintext with no cached encryption context.
      await prisma.$executeRaw`INSERT INTO messages (id, "threadId", seq, role, blocks, "runId")
        SELECT ${first} || i::text, ${first}, i, 'bot',
          jsonb_build_array(jsonb_build_object('kind', 'mcp_approval', 'name', 'Tracker',
            'serverId', CASE WHEN i = 0 THEN ${serverId}::text ELSE 'other' END, 'status', 'connected')),
          CASE WHEN i = 0 THEN NULL ELSE ${cardRunId}::text END
        FROM generate_series(0, 99) AS i`;
    });
    let pages = 0;
    let ownerReads = 0;
    const pruning = prisma.$extends({
      query: {
        message: {
          async findMany({ args, query }) {
            const rows = await query(args);
            if (args.take && ++pages === 1) {
              await runAsSystem("history retention", () =>
                prisma.message.deleteMany({ where: { threadId: first } }),
              );
            }
            return rows;
          },
        },
        run: {
          findMany({ args, query }) {
            ownerReads++;
            return query(args);
          },
        },
      },
    }) as PrismaClient;
    const actor = member(askerId);
    const events = await runAsTenant(actor, () =>
      pruning.$transaction(async (tx) => {
        const seqs = await revertConnectedMcpApprovals(tx, actor, [{ botId, serverId }]);
        await tx.botMcpServer.deleteMany({ where: { botId, serverId } });
        return seqs;
      }),
    );
    expect(events.map((event) => event.threadId)).toEqual([threadId]);
    expect(
      await runAsSystem("mcp approval fixture", () =>
        prisma.botMcpServer.count({ where: { botId, serverId } }),
      ),
    ).toBe(0);
    expect(await statuses([cardId])).toEqual(["pending"]);
    expect(pages).toBe(2);
    expect(ownerReads).toBe(1);
  });

  it.each(["personal", "organization"] as const)(
    "blocks a %s reconnect during removal even when all cards are dismissed",
    async (owner) => {
      const { botId, serverId, threadId } = await reconnectCard(owner);
      const actor = member(askerId);
      await runAsTenant(actor, () =>
        client(actor, { enqueue: vi.fn() }).mcp.assignments.dismiss({ botId, serverId }),
      );
      const writer = prisma.$extends({
        query: {
          mcpServer: {
            async delete({ args, query }) {
              const available = await runAsSystem(
                "probe approval lock",
                () =>
                  prisma.$queryRaw`SELECT id FROM mcp_servers WHERE id = ${serverId} FOR SHARE SKIP LOCKED`,
              );
              expect(available).toEqual([]);
              expect(await unlockedThreads([threadId])).toEqual([{ id: threadId }]);
              return query(args);
            },
          },
        },
      }) as PrismaClient;
      const events = await runAsTenant(actor, () =>
        writer.$transaction((tx) =>
          removeMcpServersInTransaction(tx, actor, [
            {
              id: serverId,
              secretId: null,
              organizationId: owner === "personal" ? null : organizationId,
            },
          ]),
        ),
      );
      expect(events).toEqual([]);
    },
  );

  it("locks a linked account before parent removal writes in its shared chat", async () => {
    const parent = await reconnectCard("personal");
    const account = await reconnectCard("personal");
    const actor = member(askerId);
    await runAsSystem("link connector account", () =>
      prisma.mcpServer.update({
        where: { id: account.serverId },
        data: { accountOfId: parent.serverId },
      }),
    );
    const linked = await cardFrom({ ...account, threadId: parent.threadId }, askerId, "pending");
    const writer = prisma.$extends({
      query: {
        message: {
          async update({ args, query }) {
            const available = await runAsSystem(
              "probe linked approval lock",
              () =>
                prisma.$queryRaw`SELECT id FROM mcp_servers WHERE id = ${account.serverId} FOR SHARE SKIP LOCKED`,
            );
            expect(available).toEqual([]);
            return query(args);
          },
        },
      },
    }) as PrismaClient;
    await runAsTenant(actor, () =>
      withMcpApprovalTransaction(writer, (tx) =>
        removeMcpServersInTransaction(tx, actor, [{ id: parent.serverId, secretId: null }]),
      ),
    );
    expect(await statuses([parent.cardId, linked.id])).toEqual(["dismissed", "pending"]);
    expect(
      await runAsSystem("detached account", () =>
        prisma.mcpServer.findUniqueOrThrow({ where: { id: account.serverId } }),
      ),
    ).toMatchObject({ accountOfId: null });
  });

  it("waits for a selected connector rename before locking a shared chat for replacement", async () => {
    const actor = member(askerId);
    const old = await reconnectCard("personal");
    const selected = await reconnectCard("personal");
    const previous = await cardFrom(old, askerId, "connected");
    const revoked = await cardFrom({ ...selected, threadId: old.threadId }, askerId, "connected");
    const rpc = client(actor, { enqueue: vi.fn() });
    const { replacement } = await runAsTenant(actor, () =>
      prisma.$transaction(async (tx) => {
        await tx.mcpServer.update({
          where: { id: selected.serverId },
          data: { slug: "renamed-tracker" },
        });
        const replacement = rpc.mcp.assignments.replace({
          botId: old.botId,
          assignments: [{ serverId: selected.serverId }],
        });
        replacement.catch(() => undefined);
        await pollUntil(
          async () => {
            const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
            return row?.waiting === true;
          },
          {
            intervalMs: 20,
            timeoutMs: 3000,
            waitingFor: "assignment replacement to wait on the rename",
          },
        );
        expect(await unlockedThreads([old.threadId])).toEqual([{ id: old.threadId }]);
        await revertConnectedMcpApprovals(tx, actor, [selected]);
        await tx.botMcpServer.deleteMany({
          where: { botId: selected.botId, serverId: selected.serverId, userId: askerId },
        });
        return { replacement };
      }),
    );
    expect(await replacement).toMatchObject([{ serverId: selected.serverId }]);
    expect(await statuses([previous.id, revoked.id])).toEqual(["pending", "pending"]);
  });

  it("orders approval after an in-flight replacement and preserves the resulting assignment", async () => {
    const { botId, serverId, cardId } = await reconnectCard();
    const actor = member(askerId);
    let approval: Promise<unknown> | undefined;
    const concurrent = prisma.$extends({
      query: {
        botMcpServer: {
          async deleteMany({ args, query }) {
            approval = client(actor, { enqueue: vi.fn() }).mcp.assignments.approve({
              botId,
              serverId,
            });
            approval.catch(() => undefined);
            await pollUntil(
              async () => {
                const [row] = await prisma.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted AND locktype='advisory'
          AND objid::bigint = (hashtextextended(${`mcp-assignments:${spaceId}:${askerId}`},0) & 4294967295)) AS waiting`;
                return row?.waiting === true;
              },
              { intervalMs: 20, timeoutMs: 3000, waitingFor: "approval to wait for replacement" },
            );
            return query(args);
          },
        },
      },
    }) as PrismaClient;
    await runAsTenant(actor, () =>
      client(actor, { enqueue: vi.fn() }, concurrent).mcp.assignments.replace({
        botId,
        assignments: [],
      }),
    );
    await approval;
    expect(await statuses([cardId])).toEqual(["connected"]);
    expect(
      await runAsSystem("mcp approval fixture", () =>
        prisma.botMcpServer.count({ where: { botId, serverId } }),
      ),
    ).toBe(1);
  });

  it("reopens the card when ordinary events advance the chat after every scan", async () => {
    const chat = await reconnectCard();
    const connected = await cardFrom(chat, askerId, "connected");
    const actor = member(askerId);
    let scans = 0;
    const writer = prisma.$extends({
      query: {
        message: {
          async findMany({ args, query }) {
            const rows = await query(args);
            if (args.take) {
              scans++;
              await prisma.$transaction((tx) =>
                appendEventInTransaction(tx, {
                  spaceId,
                  threadId: chat.threadId,
                  botId: chat.botId,
                  runId: chat.cardRunId,
                  type: "run.completed",
                  payload: {},
                }),
              );
            }
            return rows;
          },
        },
      },
    }) as PrismaClient;
    await runAsTenant(actor, () =>
      client(actor, { enqueue: vi.fn() }, writer).mcp.assignments.replace({
        botId: chat.botId,
        assignments: [],
      }),
    );
    expect(scans).toBe(1);
    expect(await statuses([connected.id])).toEqual(["pending"]);
  });

  it("preserves a dismissal committed after assignment removal read the card", async () => {
    const { botId, serverId, cardId, threadId } = await reconnectCard();
    const connected = { kind: "mcp_approval", name: "Tracker", serverId, status: "connected" };
    const other = { kind: "mcp_approval", name: "Other", serverId: "other" };
    const setCards = (status: string) =>
      runAsSystem("mcp approval fixture", () =>
        prisma.message.update({
          where: { id: cardId },
          data: { blocks: [connected, { ...other, status }] },
        }),
      );
    await setCards("pending");
    let dismissed = false;
    const concurrent = prisma.$extends({
      query: {
        botMcpServer: {
          async deleteMany({ args, query }) {
            expect(await unlockedThreads([threadId])).toEqual([]);
            return query(args);
          },
        },
        message: {
          async findMany({ args, query }) {
            const rows = await query(args);
            if (args.take && !dismissed) {
              dismissed = true;
              await setCards("dismissed");
            }
            return rows;
          },
        },
      },
    }) as PrismaClient;
    const actor = member(askerId);
    await runAsTenant(actor, () =>
      client(actor, { enqueue: vi.fn() }, concurrent).mcp.assignments.replace({
        botId,
        assignments: [],
      }),
    );
    const stored = await runAsSystem("mcp approval fixture", () =>
      prisma.message.findUniqueOrThrow({ where: { id: cardId }, select: { blocks: true } }),
    );
    expect(stored.blocks).toEqual([
      { ...connected, status: "pending" },
      { ...other, status: "dismissed" },
    ]);
  });

  it("refuses a pruned clicked card even when another open copy survives", async () => {
    const chat = await reconnectCard();
    const copy = await cardFrom(chat, askerId, "pending");
    const { botId, serverId, threadId, cardId } = chat;
    await runAsSystem("remove prior assignment", () =>
      prisma.botMcpServer.deleteMany({ where: { botId, serverId } }),
    );
    const pruning = prisma.$extends({
      query: {
        message: {
          async findFirst({ args, query }) {
            const row = await query(args);
            if (row?.id === cardId)
              await runAsSystem("history retention", () =>
                prisma.message.delete({ where: { id: cardId } }),
              );
            return row;
          },
        },
      },
    }) as PrismaClient;
    const actor = member(askerId);
    const enqueue = vi.fn();
    await expect(
      runAsTenant(actor, () =>
        client(actor, { enqueue }, pruning).mcp.assignments.approve({
          botId,
          serverId,
          threadId,
          messageId: cardId,
        }),
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(await statuses([copy.id])).toEqual(["pending"]);
    expect(
      await runAsSystem("check assignment", () =>
        prisma.botMcpServer.count({ where: { botId, serverId } }),
      ),
    ).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a legacy decision on another member's card after a full page of newer approval cards", async () => {
    const { botId, serverId, threadId, cardRunId, cardId } = await reconnectCard();
    await runAsSystem("mcp approval fixture", () =>
      prisma.message.createMany({
        data: Array.from({ length: 100 }, (_, index) => ({
          threadId,
          seq: index + 1000,
          role: "bot",
          blocks: [{ kind: "mcp_approval", name: "Other", serverId: "other", status: "pending" }],
        })),
      }),
    );
    const other = member(otherId);
    const jobs = { enqueue: vi.fn(async () => undefined) };

    await expect(
      runAsTenant(other, () =>
        client(other, jobs).mcp.assignments.approve({ botId, serverId, threadId }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const { runs, card } = await runAsSystem("mcp approval fixture", async () => ({
      runs: await prisma.run.findMany({ where: { threadId, id: { not: cardRunId } } }),
      card: await prisma.message.findUniqueOrThrow({
        where: { id: cardId },
        select: { id: true, blocks: true },
      }),
    }));
    expect(runs).toEqual([]);
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(storedMessageBlocks(card)).toMatchObject([{ kind: "mcp_approval", status: "pending" }]);
  });

  it("refuses the other member's card when a member taps it beside their own open one", async () => {
    const chat = await reconnectCard();
    const own = await cardFrom(chat, otherId, "pending");
    const other = member(otherId);
    const jobs = { enqueue: vi.fn(async () => undefined) };

    await expect(
      runAsTenant(other, () =>
        client(other, jobs).mcp.assignments.approve({
          botId: chat.botId,
          serverId: chat.serverId,
          threadId: chat.threadId,
          messageId: chat.cardId,
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const runs = await runAsSystem("mcp approval fixture", () =>
      prisma.run.findMany({
        where: { threadId: chat.threadId, id: { notIn: [chat.cardRunId, own.runId] } },
      }),
    );
    expect(runs).toEqual([]);
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(await statuses([chat.cardId, own.id])).toEqual(["pending", "pending"]);
  });

  it("refuses sign-in on another member's card before opening OAuth", async () => {
    const chat = await reconnectCard();
    const card = await cardFrom(chat, otherId, "pending");
    const admin = member(askerId);
    await expect(
      runAsTenant(admin, () =>
        client(admin, { enqueue: vi.fn() }).mcp.oauth.begin({
          serverId: chat.serverId,
          card: { botId: chat.botId, threadId: chat.threadId, messageId: card.id },
        }),
      ),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Only the person who asked can answer this card.",
    });
  });

  it("gives a second member their own assignment and connects only their card from Settings", async () => {
    const chat = await reconnectCard();
    const theirs = await cardFrom(chat, otherId, "pending");
    const other = member(otherId);
    const assignments = client(other, { enqueue: vi.fn(async () => undefined) }).mcp.assignments;
    await runAsTenant(other, () =>
      assignments.approve({ botId: chat.botId, serverId: chat.serverId }),
    );
    const assigned = await runAsTenant(other, () => assignments.list({ botId: chat.botId }));
    expect(assigned).toEqual(
      expect.arrayContaining([expect.objectContaining({ serverId: chat.serverId })]),
    );
    expect(await statuses([chat.cardId, theirs.id])).toEqual(["pending", "connected"]);
  });

  it.each([
    ["names the card", true],
    ["comes from an older client", false],
  ])(
    "repeats Not now on the member's own answered card beside another's open one when it %s",
    async (_, named) => {
      const chat = await reconnectCard();
      const own = await cardFrom(chat, otherId, "dismissed");
      const other = member(otherId);

      await expect(
        runAsTenant(other, () =>
          client(other, { enqueue: vi.fn(async () => undefined) }).mcp.assignments.dismiss({
            botId: chat.botId,
            serverId: chat.serverId,
            threadId: chat.threadId,
            ...(named ? { messageId: own.id } : {}),
          }),
        ),
      ).resolves.toEqual({ ok: true });
      expect(await statuses([chat.cardId, own.id])).toEqual(["pending", "dismissed"]);
    },
  );
  it("dismisses the member's own card after its server is deleted", async () => {
    const chat = await reconnectCard();
    const actor = member(askerId);
    await runAsSystem("mcp approval fixture", async () => {
      await prisma.botMcpServer.deleteMany({ where: { serverId: chat.serverId } });
      await prisma.mcpServer.delete({ where: { id: chat.serverId } });
    });

    await expect(
      runAsTenant(actor, () =>
        client(actor, { enqueue: vi.fn(async () => undefined) }).mcp.assignments.dismiss({
          botId: chat.botId,
          serverId: chat.serverId,
          threadId: chat.threadId,
          messageId: chat.cardId,
        }),
      ),
    ).resolves.toEqual({ ok: true });
    expect(await statuses([chat.cardId])).toEqual(["dismissed"]);
  });

  it("still refuses another member's card after its server is deleted", async () => {
    const chat = await reconnectCard();
    const other = member(otherId);
    await runAsSystem("mcp approval fixture", async () => {
      await prisma.botMcpServer.deleteMany({ where: { serverId: chat.serverId } });
      await prisma.mcpServer.delete({ where: { id: chat.serverId } });
    });

    await expect(
      runAsTenant(other, () =>
        client(other, { enqueue: vi.fn(async () => undefined) }).mcp.assignments.dismiss({
          botId: chat.botId,
          serverId: chat.serverId,
          threadId: chat.threadId,
          messageId: chat.cardId,
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await statuses([chat.cardId])).toEqual(["pending"]);
  });

  it("connects a card in a member's own chat with a private bot", async () => {
    const chat = await runAsSystem("mcp approval fixture", async () => {
      const bot = await prisma.bot.create({
        data: {
          spaceId,
          userId: askerId,
          name: "Private",
          color: "ink",
          conversationMode: "private",
        },
      });
      await prisma.thread.create({ data: { spaceId, botId: bot.id, userId: askerId } });
      const server = await prisma.mcpServer.create({
        data: {
          organizationId,
          slug: `tracker-${bot.id}`,
          name: "Tracker",
          transport: "streamable_http",
          endpoint: "https://mcp.tracker.example.test/mcp",
        },
      });
      const thread = await prisma.thread.create({
        data: { spaceId, memberBotId: bot.id, memberUserId: otherId, userId: otherId },
      });
      return { botId: bot.id, serverId: server.id, threadId: thread.id };
    });
    const card = await cardFrom(chat, otherId, "pending");
    const other = member(otherId);
    const enqueue = vi.fn(async () => undefined);
    await runAsTenant(other, () =>
      client(other, { enqueue }).mcp.assignments.approve({ ...chat, messageId: card.id }),
    );
    expect(await statuses([card.id])).toEqual(["connected"]);
    expect(enqueue).toHaveBeenCalled();
  });
});
