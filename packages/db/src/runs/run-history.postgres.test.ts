import type { MessageBlock } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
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
      const run = await system.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          prompt: "fixture",
          userId,
          status: "running",
          trigger,
        },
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

  it("excludes the external transcript in an uncached history read", async () => {
    const created = [];
    for (const role of ["user", "bot"] as const) {
      const message = await createThreadMessage(system, {
        threadId,
        role,
        externalChat: true,
        blocks: [{ kind: "text", text: `External ${role}` }],
      });
      created.push(message.id);
    }
    try {
      expect(await history()).toEqual(Object.values(ids).sort());
    } finally {
      await system.message.deleteMany({ where: { id: { in: created } } });
    }
  });

  it("adds the last reply of each earlier routine run that posted one, however far back", async () => {
    const routine = await system.routine.create({
      data: { spaceId, botId, userId, threadId, name: "Digest", prompt: "Send it", crons: [] },
    });
    let created = Date.now() - 60_000;
    const routineRun = async (status: string, clientNonce?: string) => {
      created += 1_000;

      return system.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          prompt: "Send it",
          userId,
          status,
          trigger: "routine",
          routineId: clientNonce ? null : routine.id,
          clientNonce,
          createdAt: new Date(created),
        },
      });
    };
    const personalPrefix = "strategic-initiative:personal:";
    const personal = await routineRun("completed", `${personalPrefix}${botId}:1`);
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
    const alert = await reply(personal.id, "Flight delayed");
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
      // A personal check has no routine ID. It keeps its own alert past the window,
      // without picking up the newer scheduled digests.
      const check = await runAsTenant({ spaceId, userId }, () =>
        loadRunHistoryMessages(
          prisma,
          current,
          1,
          undefined,
          {
            personalPrefix,
            earlierResults: 2,
          },
          { includeToolHistory: false },
        ),
      );
      expect(check.map((message) => message.id)).toEqual([latest, alert]);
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
      await system.run.deleteMany({
        where: { OR: [{ routineId: routine.id }, { id: personal.id }] },
      });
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

    const ownerTurn = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        prompt: "fixture",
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
        prompt: "fixture",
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
        loadRunHistoryMessages(prisma, routineRun, 1, undefined, {
          routineId: "no-routine",
          earlierResults: 0,
          ownerMessages: 1,
        }),
      );
      expect(read.map((message) => message.id)).toEqual([answer, ask]);
      expect(read[1]).toMatchObject({ replyToMessageId: null, replyTo: null, replyQuote: null });
    } finally {
      await system.message.deleteMany({ where: { id: { in: posted } } });
      await system.run.deleteMany({ where: { id: { in: [ownerTurn.id, routineRun.id] } } });
    }
  });

  it("excludes messages at or below the compaction cursor from all routine history selections", async () => {
    const routine = await system.routine.create({
      data: { spaceId, botId, userId, threadId, name: "Digest", prompt: "Send it", crons: [] },
    });
    const task = {
      id: crypto.randomUUID(),
      spaceId,
      botId,
      threadId,
      userId,
      prompt: "Send it",
      status: "completed",
    };
    const earlier = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        prompt: task.prompt,
        userId,
        status: "completed",
        trigger: "routine",
        routineId: routine.id,
      },
    });
    const posted: string[] = [];
    try {
      const addOwnerMessage = async (text: string) => {
        const message = await createThreadMessage(system, {
          threadId,
          botId,
          role: "user",
          authorUserId: userId,
          blocks: [{ kind: "text", text }],
        });
        posted.push(message.id);
        return message;
      };
      await addOwnerMessage("Old decision");
      const result = await createThreadMessage(system, {
        threadId,
        botId,
        role: "bot",
        blocks: [{ kind: "text", text: "Old digest" }],
      });
      posted.push(result.id);
      await system.message.update({ where: { id: result.id }, data: { runId: earlier.id } });
      const current = await addOwnerMessage("New decision");
      await system.thread.update({
        where: { id: threadId },
        data: { historyCompactedUpToSeq: result.seq },
      });

      const read = await runAsTenant({ spaceId, userId }, () =>
        loadRunHistoryMessages(
          prisma,
          { id: runId, threadId, botId, userId },
          10,
          undefined,
          {
            routineId: routine.id,
            earlierResults: 2,
            ownerMessages: 10,
          },
          { includeToolHistory: false },
        ),
      );
      expect(read.map((message) => message.id)).toEqual([current.id]);
    } finally {
      await system.thread.update({
        where: { id: threadId },
        data: { historyCompactedUpToSeq: null },
      });
      await system.message.deleteMany({ where: { id: { in: posted } } });
      await system.run.delete({ where: { taskId: task.id } });
      await system.routine.delete({ where: { id: routine.id } });
    }
  });

  it("gives a run that does not know its channel only its waking message and own replies", async () => {
    expect(await history({ sourceMessageId: ids.lostMarker })).toEqual(
      [ids.lostMarker, ids.ownReply].sort(),
    );
  });
});
