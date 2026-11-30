import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb, Prisma } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import { createThreadMessage, loadRunHistoryMessages } from "../threads/messages.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

describePostgres("what a run reads of its thread (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let provisioned = false;
  let userId: string;
  let spaceId: string;
  let botId: string;
  let threadId: string;
  const address = `+1555${Math.floor(Math.random() * 9_000_000 + 1_000_000)}`;
  const ids: Record<
    "privateAsk" | "privateReply" | "channel" | "otherChannel" | "lostMarker" | "ownReply",
    string
  > = {
    privateAsk: "",
    privateReply: "",
    channel: "",
    otherChannel: "",
    lostMarker: "",
    ownReply: "",
  };
  let runId: string;

  const channelMessage = (channelId: string, text: string): MessageBlock => ({
    kind: "channel_message",
    provider: "sendblue",
    channelId,
    fromAddress: "+15550000001",
    fromLabel: "Pat",
    text,
  });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      try {
        await db.prisma.$disconnect();
      } finally {
        await db.pool.end();
      }
    };
    ({ userId, spaceId, botId, threadId } = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "sendblue", address }),
    ));
    provisioned = true;
    const startRun = async (trigger: string) => {
      const task = await system.task.create({
        data: { spaceId, botId, threadId, userId, prompt: "fixture", status: "running" },
      });
      const run = await system.run.create({
        data: { spaceId, botId, threadId, taskId: task.id, userId, status: "running", trigger },
      });
      return run.id;
    };
    const privateRunId = await startRun("user");
    runId = await startRun("messaging");
    const add = async (role: "user" | "bot", blocks: MessageBlock[], run?: string) => {
      const { id } = await createThreadMessage(system, { threadId, role, blocks, botId });
      if (run) await system.message.update({ where: { id }, data: { runId: run } });
      return id;
    };
    ids.privateAsk = await add("user", [{ kind: "text", text: "My door code is 4821" }]);
    ids.privateReply = await add("bot", [{ kind: "text", text: "Saved." }], privateRunId);
    ids.channel = await add("user", [channelMessage("channel-a", "Lunch at noon?")]);
    ids.otherChannel = await add("user", [channelMessage("channel-b", "Other group")]);
    ids.lostMarker = await add("user", [{ kind: "text", text: "What's new?" }]);
    // The row an older writer left: a group message without its marker, beside a stray entry.
    await system.message.update({
      where: { id: ids.lostMarker },
      data: { blocks: [{ kind: "text", text: "What's new?" }, { text: "no kind" }] },
    });
    ids.ownReply = await add("bot", [{ kind: "text", text: "Working on it" }], runId);
  });

  afterAll(async () => {
    try {
      if (prisma && provisioned) {
        await system.messagingIdentity.deleteMany({ where: { provider: "sendblue", address } });
        await system.organization.deleteMany({ where: { id: spaceId } });
        await system.user.deleteMany({ where: { id: userId } });
      }
    } finally {
      await close?.();
    }
  });

  const history = async (groupTurn?: Parameters<typeof loadRunHistoryMessages>[3]) =>
    (
      await runAsTenant({ spaceId, userId }, () =>
        loadRunHistoryMessages(prisma, { id: runId, threadId, botId, userId }, 100, groupTurn),
      )
    )
      .map((message) => message.id)
      .sort();

  it("gives a private run the whole thread", async () => {
    expect(await history()).toEqual(Object.values(ids).sort());
  });

  it("gives a channel run its channel's messages and its own replies", async () => {
    expect(await history({ channelId: "channel-a" })).toEqual([ids.channel, ids.ownReply].sort());
  });

  it("adds the last reply of each earlier routine run that posted one, however far back", async () => {
    const routine = await system.routine.create({
      data: { spaceId, botId, userId, threadId, name: "Digest", prompt: "Send it", crons: [] },
    });
    let created = Date.now() - 60_000;
    const routineRun = async (status: string) => {
      created += 1_000;
      const task = await system.task.create({
        data: { spaceId, botId, threadId, userId, prompt: "Send it", status },
      });
      return system.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          taskId: task.id,
          userId,
          status,
          trigger: "routine",
          routineId: routine.id,
          createdAt: new Date(created),
        },
      });
    };
    const older = await routineRun("completed");
    const newer = await routineRun("completed");
    // Handed to a working run, or quiet because nothing changed: completed, and posted nothing.
    for (let quiet = 0; quiet < 12; quiet += 1) await routineRun("completed");
    const failed = await routineRun("failed");
    const current = await routineRun("running");
    const posted: string[] = [];
    const reply = async (runId: string, text: string, role: "bot" | "user" = "bot") => {
      const { id } = await createThreadMessage(system, {
        threadId,
        role,
        blocks: [{ kind: "text", text }],
        botId,
        ...(role === "user" ? { authorUserId: userId } : {}),
      });
      posted.push(id);
      if (role === "bot") await system.message.update({ where: { id }, data: { runId } });
      return id;
    };
    const olderResult = await reply(older.id, "Digest: three items");
    await reply(newer.id, "Your helper found four items");
    const newerResult = await reply(newer.id, "Digest: four items");
    await reply(failed.id, "Could not finish");
    const latest = await reply(current.id, "Thanks", "user");
    try {
      const read = await runAsTenant({ spaceId, userId }, () =>
        loadRunHistoryMessages(prisma, current, 1, undefined, {
          routineId: routine.id,
          earlierResults: 2,
        }),
      );
      expect(read.map((message) => message.id)).toEqual([latest, newerResult, olderResult]);
      // Everything else in the chat: messages whose author is not the owner, channel messages,
      // and the bot's replies to them.
      const whole = await runAsTenant({ spaceId, userId }, () =>
        loadRunHistoryMessages(prisma, current, 100, undefined, {
          routineId: routine.id,
          earlierResults: 0,
        }),
      );
      const wholeIds = whole.map((message) => message.id);
      expect(wholeIds).toEqual(expect.arrayContaining([latest, olderResult, ids.privateReply]));
      expect(wholeIds).not.toContain(ids.channel);
      expect(wholeIds).not.toContain(ids.privateAsk);
      // The bot's reply in a turn a connected channel started.
      expect(wholeIds).not.toContain(ids.ownReply);
    } finally {
      await system.message.deleteMany({ where: { id: { in: posted } } });
      await system.run.deleteMany({ where: { routineId: routine.id } });
      await system.routine.delete({ where: { id: routine.id } });
    }
  });

  it("fills a routine's window with what it may read, without others' replies or reply targets", async () => {
    const posted: string[] = [];
    const add = async (
      role: "user" | "bot",
      blocks: unknown[],
      extra: { runId?: string; authorUserId?: string; replyToMessageId?: string } = {},
    ) => {
      const { id } = await createThreadMessage(system, {
        threadId,
        role,
        blocks: [{ kind: "text", text: "placeholder" }],
        botId,
        ...(extra.authorUserId ? { authorUserId: extra.authorUserId } : {}),
      });
      await system.message.update({
        where: { id },
        data: {
          blocks: blocks as never,
          ...(extra.runId ? { runId: extra.runId } : {}),
          ...(extra.replyToMessageId ? { replyToMessageId: extra.replyToMessageId } : {}),
        },
      });
      posted.push(id);
      return id;
    };
    const task = await system.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "fixture", status: "completed" },
    });
    const ownerTurn = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId,
        status: "completed",
        trigger: "user",
      },
    });
    const routineRun = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId,
        status: "running",
        trigger: "routine",
      },
    });
    const text = (body: string) => [{ kind: "text", text: body }];
    const ask = await add("user", text("Plan the launch"), {
      authorUserId: userId,
      replyToMessageId: ids.channel,
    });
    const answer = await add("bot", text("Here is the plan"), { runId: ownerTurn.id });
    // A message whose entries cannot all be read, then a dozen replies to a connected channel.
    await add("user", [{ kind: "text", text: "Fine" }, { text: "no kind" }], {
      authorUserId: userId,
    });
    for (let reply = 0; reply < 12; reply += 1)
      await add("bot", text(`Channel reply ${reply}`), { runId });
    try {
      const read = await runAsTenant({ spaceId, userId }, () =>
        loadRunHistoryMessages(prisma, routineRun, 2, undefined, {
          routineId: "no-routine",
          earlierResults: 0,
        }),
      );
      expect(read.map((message) => message.id)).toEqual([answer, ask]);
      expect(read[1]).toMatchObject({ replyToMessageId: null, replyTo: null, replyQuote: null });
    } finally {
      await system.message.deleteMany({ where: { id: { in: posted } } });
      await system.run.deleteMany({ where: { id: { in: [ownerTurn.id, routineRun.id] } } });
    }
  });

  it("gives a run that does not know its channel only its waking message and own replies", async () => {
    expect(await history({ sourceMessageId: ids.lostMarker })).toEqual(
      [ids.lostMarker, ids.ownReply].sort(),
    );
  });

  describe("the earlier results of a routine", () => {
    /** The statement a spied `$queryRaw` call sent, to explain it as the code sent it. */
    const sent = (call: unknown[]) => {
      const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
      return Prisma.sql(strings, ...values);
    };

    /** The buffers a statement read. The root of its plan counts every node below it. */
    const buffersOf = async (statement: Prisma.Sql) => {
      const explained = await runAsTenant({ spaceId, userId }, () =>
        prisma.$queryRaw<
          Array<{
            "QUERY PLAN": Array<{
              Plan: { "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number };
            }>;
          }>
        >(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`),
      );
      const plan = explained[0]!["QUERY PLAN"][0]!.Plan;
      return (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
    };

    /**
     * What a run of `routineId` reads as its earlier results, beside every statement it sent: the
     * chat's readable window first, then the walk back through the chat for the replies.
     */
    const earlierResults = async (
      routineId: string,
      current: string,
      limit: number,
      inThread = threadId,
    ) => {
      const querySpy = vi.spyOn(prisma, "$queryRaw");
      try {
        const messages = await runAsTenant({ spaceId, userId }, () =>
          loadRunHistoryMessages(
            prisma,
            { id: current, threadId: inThread, botId, userId },
            0,
            undefined,
            {
              routineId,
              earlierResults: limit,
            },
          ),
        );
        return {
          ids: messages.map((message) => message.id),
          statements: querySpy.mock.calls.map(sent),
        };
      } finally {
        querySpy.mockRestore();
      }
    };

    /** The routine's last replies by its own runs, newest first: one index lookup per run. */
    const byRunStatement = (routineId: string, current: string, limit: number) => Prisma.sql`
      SELECT last_reply.id FROM runs r
      CROSS JOIN LATERAL (
        SELECT m.id FROM messages m
        WHERE m."runId" = r.id AND m."threadId" = ${threadId} AND m.role = 'bot'
        ORDER BY m.seq DESC
        LIMIT 1
      ) last_reply
      WHERE r."routineId" = ${routineId} AND r."threadId" = ${threadId}
        AND r.id <> ${current} AND r.status = 'completed' AND r."userId" = ${userId}
      ORDER BY r."createdAt" DESC
      LIMIT ${limit}`;

    const repliesByRun = async (routineId: string, current: string, limit: number) =>
      (
        await runAsTenant({ spaceId, userId }, () =>
          prisma.$queryRaw<Array<{ id: string }>>(byRunStatement(routineId, current, limit)),
        )
      ).map((row) => row.id);

    /** The buffers of the statements that walked the chat for the earlier results. */
    const walkedBuffers = async (statements: Prisma.Sql[]) => {
      const buffers = await Promise.all(statements.slice(1).map(buffersOf));
      return buffers.reduce((sum, read) => sum + read, 0);
    };

    /** A routine whose every run starts a second after the one before it. */
    const routineWithRuns = async (name: string) => {
      const routine = await system.routine.create({
        data: { spaceId, botId, userId, threadId, name, prompt: "Send it", crons: [] },
      });
      const messageIds: string[] = [];
      let created = Date.now() - 3_600_000;
      const start = async (
        options: { status?: string; threadId?: string; userId?: string } = {},
      ) => {
        created += 1_000;
        const inThread = options.threadId ?? threadId;
        const task = await system.task.create({
          data: {
            spaceId,
            botId,
            threadId: inThread,
            userId,
            prompt: "Send it",
            status: "completed",
          },
        });
        const run = await system.run.create({
          data: {
            spaceId,
            botId,
            threadId: inThread,
            taskId: task.id,
            userId: options.userId ?? userId,
            status: options.status ?? "completed",
            trigger: "routine",
            routineId: routine.id,
            createdAt: new Date(created),
          },
        });
        return run.id;
      };
      const say = async (options: {
        text: string;
        runId?: string;
        role?: "bot" | "user";
        threadId?: string;
        allowCancelledRun?: boolean;
      }) => {
        const { id } = await createThreadMessage(system, {
          threadId: options.threadId ?? threadId,
          role: options.role ?? "bot",
          blocks: [{ kind: "text", text: options.text }],
          botId,
          runId: options.runId,
          ...(options.role === "user" ? { authorUserId: userId } : {}),
          ...(options.allowCancelledRun ? { allowCancelledRun: true } : {}),
        });
        messageIds.push(id);
        return id;
      };
      /** `count` more runs of the routine, completed, that posted nothing. */
      const quiet = async (count: number) => {
        const tag = randomUUID();
        const taskIds = Array.from({ length: count }, (_, n) => `quiet-task-${tag}-${n}`);
        const runRows = taskIds.map((taskId) => {
          created += 1_000;
          return {
            id: `quiet-run-${taskId}`,
            spaceId,
            botId,
            threadId,
            taskId,
            userId,
            status: "completed",
            trigger: "routine",
            routineId: routine.id,
            createdAt: new Date(created),
          };
        });
        await system.task.createMany({
          data: taskIds.map((id) => ({
            id,
            spaceId,
            botId,
            threadId,
            userId,
            prompt: "Send it",
            status: "completed",
          })),
        });
        await system.run.createMany({ data: runRows });
      };
      /** `count` bot messages of the chat that belong to no run, after all it holds. */
      const fill = async (count: number) => {
        const thread = await system.thread.findUniqueOrThrow({ where: { id: threadId } });
        const tag = randomUUID();
        const ids = Array.from({ length: count }, (_, n) => `chat-${tag}-${n}`);
        await system.message.createMany({
          data: ids.map((id, n) => ({
            id,
            threadId,
            seq: thread.nextMessageSeq + n,
            role: "bot",
            botId,
            blocks: [{ kind: "text", text: "Earlier chat" }],
          })),
        });
        // The next message takes its place from the thread, so it must not collide with these.
        await system.thread.update({
          where: { id: threadId },
          data: { nextMessageSeq: thread.nextMessageSeq + count },
        });
        messageIds.push(...ids);
      };
      /**
       * Messages where an account import keeps them: at the `seq` of the chat they came from,
       * which may have gaps and need not start where a thread counts from.
       */
      const imported = async (
        seqs: number[],
        options: { threadId?: string; runId?: string; role?: "bot" | "user" } = {},
      ) => {
        const ids = seqs.map(() => randomUUID());
        await system.message.createMany({
          data: seqs.map((seq, n) => ({
            id: ids[n],
            threadId: options.threadId ?? threadId,
            seq,
            role: options.role ?? "bot",
            botId,
            blocks: [{ kind: "text", text: "Imported chat" }],
            runId: options.runId,
            ...(options.role === "user" ? { authorUserId: userId } : {}),
          })),
        });
        messageIds.push(...ids);
        return ids;
      };
      const clear = async () => {
        await system.message.deleteMany({ where: { id: { in: messageIds } } });
        await system.run.deleteMany({ where: { routineId: routine.id } });
        await system.routine.deleteMany({ where: { id: routine.id } });
      };
      return { id: routine.id, start, say, quiet, fill, imported, clear };
    };

    it("gives what the routine's runs give, read from the chat's replies", async () => {
      // A thread names one owner; this bot may stand in for the helper a thread belongs to.
      const otherThread = await system.thread.create({
        data: { spaceId, userId, helperBotId: botId },
      });
      const routine = await routineWithRuns("Digest");
      const other = await routineWithRuns("Other routine");
      try {
        const old = await routine.start();
        await routine.say({ text: "Looking", runId: old });
        await routine.say({ text: "Still looking", runId: old });
        const oldReply = await routine.say({ text: "Digest: three items", runId: old });
        // Quiet because nothing changed, then a turn of the owner's own under the same run.
        await routine.quiet(2);
        await routine.say({ text: "A note", runId: old, role: "user" });
        const elsewhere = await routine.start({ threadId: otherThread.id });
        await routine.say({
          text: "Digest for another chat",
          runId: elsewhere,
          threadId: otherThread.id,
        });
        const members = await routine.start({ userId: "another-member" });
        await routine.say({ text: "Another member's digest", runId: members });
        const foreign = await other.start();
        await other.say({ text: "Another routine's reply", runId: foreign });
        await routine.quiet(1);
        const failed = await routine.start({ status: "failed" });
        await routine.say({ text: "Could not finish", runId: failed });
        const mid = await routine.start();
        const midReply = await routine.say({ text: "Digest: four items", runId: mid });
        const cancelled = await routine.start({ status: "cancelled" });
        await routine.say({ text: "Cut short", runId: cancelled, allowCancelledRun: true });
        const running = await routine.start({ status: "running" });
        await routine.say({ text: "Working on it", runId: running });
        await routine.say({ text: "A notice without a run" });
        await routine.quiet(1);
        const newest = await routine.start();
        await routine.say({ text: "Draft", runId: newest });
        const newestReply = await routine.say({ text: "Digest: five items", runId: newest });
        const current = await routine.start({ status: "running" });
        await routine.say({ text: "Thanks", runId: current });
        for (const [limit, expected] of [
          [2, [newestReply, midReply]],
          [4, [newestReply, midReply, oldReply]],
        ] as const) {
          const read = await earlierResults(routine.id, current, limit);
          expect(read.ids).toEqual(expected);
          expect(await repliesByRun(routine.id, current, limit)).toEqual(expected);
        }
      } finally {
        await routine.clear();
        await other.clear();
        await system.thread.delete({ where: { id: otherThread.id } });
      }
    });

    it("reads replies older than the chat's first page, however much chat follows them", async () => {
      const routine = await routineWithRuns("Old replies");
      try {
        const older = await routine.start();
        const olderReply = await routine.say({ text: "Digest: three items", runId: older });
        const newer = await routine.start();
        const newerReply = await routine.say({ text: "Digest: four items", runId: newer });
        const current = await routine.start({ status: "running" });
        // More chat than one page reads, after them.
        await routine.fill(1_200);
        const read = await earlierResults(routine.id, current, 2);
        expect(read.ids).toEqual([newerReply, olderReply]);
        expect(await repliesByRun(routine.id, current, 2)).toEqual([newerReply, olderReply]);
      } finally {
        await routine.clear();
      }
    });

    it("reads past other chat without reading the routine's quiet runs", async () => {
      const routine = await routineWithRuns("Busy chat");
      try {
        const older = await routine.start();
        const olderReply = await routine.say({ text: "Digest: three items", runId: older });
        const newer = await routine.start();
        const newerReply = await routine.say({ text: "Digest: four items", runId: newer });
        const current = await routine.start({ status: "running" });
        // More chat than one page reads, after the replies and the quiet runs.
        await routine.fill(1_200);
        const read = async () => {
          const { ids, statements } = await earlierResults(routine.id, current, 2);
          return {
            ids,
            walked: await walkedBuffers(statements),
            byRuns: await buffersOf(byRunStatement(routine.id, current, 2)),
          };
        };
        await routine.quiet(50);
        const few = await read();
        await routine.quiet(1_450);
        const many = await read();
        expect(many.ids).toEqual([newerReply, olderReply]);
        // One lookup per quiet run adds up when the routine's runs are read; nothing of a quiet
        // run is in the chat, so reading past the chat costs the same however many there are.
        expect(many.byRuns).toBeGreaterThan(few.byRuns * 4);
        expect(many.walked).toBeLessThanOrEqual(few.walked * 2);
        expect(many.walked).toBeLessThan(many.byRuns);
      } finally {
        await routine.clear();
      }
    });

    it("keeps the runs whose last reply is newest when one run outlives a later one", async () => {
      const routine = await routineWithRuns("Overlapping");
      try {
        const early = await routine.start();
        const middle = await routine.start();
        const late = await routine.start();
        const lateReply = await routine.say({ text: "Latest run, first to finish", runId: late });
        const middleReply = await routine.say({ text: "Middle run", runId: middle });
        const earlyReply = await routine.say({
          text: "Earliest run, last to finish",
          runId: early,
        });
        const current = await routine.start({ status: "running" });
        // The earliest run's reply is the newest in the chat, so it and the middle run's are kept.
        expect((await earlierResults(routine.id, current, 2)).ids).toEqual([
          earlyReply,
          middleReply,
        ]);
        // Read by their runs, the latest and the middle run's replies are kept instead.
        expect(await repliesByRun(routine.id, current, 2)).toEqual([lateReply, middleReply]);
      } finally {
        await routine.clear();
      }
    });

    it("keeps the same replies when other chat follows them", async () => {
      const routine = await routineWithRuns("Overlapping, then chat");
      try {
        const early = await routine.start();
        const middle = await routine.start();
        const late = await routine.start();
        await routine.say({ text: "Latest run, first to finish", runId: late });
        const middleReply = await routine.say({ text: "Middle run", runId: middle });
        const earlyReply = await routine.say({
          text: "Earliest run, last to finish",
          runId: early,
        });
        const current = await routine.start({ status: "running" });
        const before = (await earlierResults(routine.id, current, 2)).ids;
        expect(before).toEqual([earlyReply, middleReply]);
        // More chat than one page reads, after them. Nothing about the routine's replies changed,
        // so the prompt gets the same results, now read from the next page of the chat.
        await routine.fill(1_200);
        expect((await earlierResults(routine.id, current, 2)).ids).toEqual(before);
      } finally {
        await routine.clear();
      }
    });

    it("leaves out a run that posted again once the page holding its last reply was read", async () => {
      const routine = await routineWithRuns("Finishing between pages");
      try {
        const older = await routine.start();
        const olderReply = await routine.say({ text: "Digest: three items", runId: older });
        // Still working while the page above is read. Its last reply lands above the other chat.
        const finishing = await routine.start({ status: "running" });
        await routine.say({ text: "Looking", runId: finishing });
        await routine.fill(1_100);
        await routine.say({ text: "Digest: five items", runId: finishing });
        const current = await routine.start({ status: "running" });
        const queryRaw = prisma.$queryRaw.bind(prisma);
        let firstPageRead = false;
        // The run finishes between the first page and the next.
        vi.spyOn(prisma, "$queryRaw").mockImplementation(((...args: unknown[]) => {
          const read = (queryRaw as (...inner: unknown[]) => PromiseLike<unknown>)(...args);
          const [strings] = args as [TemplateStringsArray, ...unknown[]];
          if (firstPageRead || !strings.join("?").includes("JOIN LATERAL")) return read;
          firstPageRead = true;
          return Promise.resolve(read).then(async (rows) => {
            await system.run.update({ where: { id: finishing }, data: { status: "completed" } });
            return rows;
          });
        }) as typeof prisma.$queryRaw);
        const read = await runAsTenant({ spaceId, userId }, () =>
          loadRunHistoryMessages(prisma, { id: current, threadId, botId, userId }, 0, undefined, {
            routineId: routine.id,
            earlierResults: 2,
          }),
        );
        // Its reply below is no longer its last one, so it is left out, not reported by that reply.
        expect(read.map((message) => message.id)).toEqual([olderReply]);
      } finally {
        vi.restoreAllMocks();
        await routine.clear();
      }
    });

    /** A chat of its own: what it holds is written by hand, not through the thread's counter. */
    const ownChat = () => system.thread.create({ data: { spaceId, userId, helperBotId: botId } });
    const INT32_MIN = -(2 ** 31);

    it("reads a reply across a gap in the chat's numbering in one page", async () => {
      // An import keeps the numbering of the chat it came from, spread however it was.
      const importedChat = await ownChat();
      const routine = await routineWithRuns("Gap");
      try {
        const older = await routine.start({ threadId: importedChat.id });
        const [olderReply] = await routine.imported([0], {
          threadId: importedChat.id,
          runId: older,
        });
        await routine.imported([1_000_001], { threadId: importedChat.id });
        const current = await routine.start({ status: "running", threadId: importedChat.id });
        const read = await earlierResults(routine.id, current, 1, importedChat.id);
        expect(read.ids).toEqual([olderReply]);
        // Where a page starts and ends is read from the chat, so no step is spent on the gap.
        expect(read.statements.slice(1)).toHaveLength(2);
      } finally {
        await routine.clear();
        await system.thread.delete({ where: { id: importedChat.id } });
      }
    });

    it("reads replies imported at the smallest place the column holds", async () => {
      const importedChat = await ownChat();
      const routine = await routineWithRuns("Lowest");
      try {
        const older = await routine.start({ threadId: importedChat.id });
        const newer = await routine.start({ threadId: importedChat.id });
        await routine.imported([INT32_MIN], { threadId: importedChat.id, role: "user" });
        const [olderReply] = await routine.imported([INT32_MIN + 1], {
          threadId: importedChat.id,
          runId: older,
        });
        await routine.imported([INT32_MIN + 2], { threadId: importedChat.id });
        const [newerReply] = await routine.imported([INT32_MIN + 3], {
          threadId: importedChat.id,
          runId: newer,
        });
        const current = await routine.start({ status: "running", threadId: importedChat.id });
        const read = await earlierResults(routine.id, current, 4, importedChat.id);
        expect(read.ids).toEqual([newerReply, olderReply]);
      } finally {
        await routine.clear();
        await system.thread.delete({ where: { id: importedChat.id } });
      }
    });

    it("ends the walk once a full last page starts at the smallest seq", async () => {
      const importedChat = await ownChat();
      const routine = await routineWithRuns("Two full pages");
      try {
        const older = await routine.start({ threadId: importedChat.id });
        const newer = await routine.start({ threadId: importedChat.id });
        // Two pages of chat, and nothing below the second, whose oldest message is the smallest.
        await routine.imported([INT32_MIN], { threadId: importedChat.id, role: "user" });
        const [olderReply] = await routine.imported([INT32_MIN + 1], {
          threadId: importedChat.id,
          runId: older,
        });
        await routine.imported(
          Array.from({ length: 1_997 }, (_, n) => INT32_MIN + 2 + n),
          {
            threadId: importedChat.id,
          },
        );
        const [newerReply] = await routine.imported([INT32_MIN + 1_999], {
          threadId: importedChat.id,
          runId: newer,
        });
        const current = await routine.start({ status: "running", threadId: importedChat.id });
        const read = await earlierResults(routine.id, current, 3, importedChat.id);
        expect(read.ids).toEqual([newerReply, olderReply]);
        // Two pages of two statements, then one look below the last, which finds nothing.
        expect(read.statements.slice(1)).toHaveLength(5);
      } finally {
        await routine.clear();
        await system.thread.delete({ where: { id: importedChat.id } });
      }
    });
  });
});
