import type { NotificationMessage } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { notifyMemberMessage, notifyMemorySuggestion, notifyRun } from "./run-notifications.js";

vi.mock("../../notifications/notification-identity.js", () => ({
  notificationIdentity: async () => undefined,
}));
afterEach(() => {
  snoozing.clear();
  muted.clear();
});
// Each person's own unread count: Ada has 2 unread chats, Bea 5.
const snoozing = vi.hoisted(() => new Set<string>());
const muted = vi.hoisted(() => new Map<string, boolean>());
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/db")>()),
  runAsSystem: (_reason: string, action: () => unknown) => action(),
  countUnreadInboxChats: async (_: unknown, { userId }: { userId: string }) =>
    userId === "user-1" ? 2 : 5,
  ensureMemberThread: async () => "member-thread",
  botChatThreadId: async () => "bot-thread",
  memorySuggestionReviewerIds: async () => ["user-1"],
  chatHoldsFor: async (_: unknown, _threadId: string, userIds: string[]) =>
    new Map(
      userIds.flatMap((userId) => {
        const hold = { snoozed: snoozing.has(userId), muted: muted.get(userId) ?? null };
        return hold.snoozed || hold.muted !== null ? [[userId, hold]] : [];
      }),
    ),
}));

async function suggest(notifyOnFinish = true) {
  const { value, send } = deps();
  (value.prisma as unknown as { bot: unknown }).bot = {
    findFirst: async () => ({
      id: "bot-1",
      name: "Scout",
      color: "#000000",
      avatarSet: "",
      userId: "user-2",
      conversationMode: "private",
      notifyOnFinish,
    }),
  };
  await notifyMemorySuggestion(value, {
    spaceId: "space-1",
    botId: "bot-1",
    proposerUserId: "user-2",
    content: "A reusable procedure.",
  });
  return send;
}

it("tells a reviewer about a memory suggestion as news", async () => {
  expect(await suggest()).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "completion", threadId: "member-thread" }),
    expect.anything(),
  );
});

it("holds a memory suggestion from a bot that is silent by default until the reviewer unmutes it", async () => {
  expect(await suggest(false)).not.toHaveBeenCalled();
  muted.set("user-1", false);
  expect(await suggest(false)).toHaveBeenCalled();
});

it("holds a memory suggestion for a reviewer who muted the bot", async () => {
  muted.set("user-1", true);
  expect(await suggest()).not.toHaveBeenCalled();
});

const run = {
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  threadId: "thread-1",
  trigger: "user",
};

const message: NotificationMessage = {
  kind: "completion",
  title: "Scout finished",
  body: "The report is ready.",
  botId: "bot-1",
  threadId: "thread-1",
  runId: "run-1",
};

function deps({
  notifyOnFinish = true,
  groupId = null as string | null,
  externalConversationId = null as string | null,
  workspaceId = "T-1",
  publish = vi.fn(async () => undefined),
  members = ["user-1"],
} = {}) {
  const send = vi.fn(
    async (_notice: NotificationMessage, _context: { userId: string }) => undefined,
  );
  const value = {
    prisma: {
      spaceMember: {
        findMany: async ({ where }: { where: { spaceId: string } }) =>
          where.spaceId === "space-1" ? members.map((userId) => ({ userId })) : [],
      },
      thread: {
        findFirst: async () => ({
          bot: { id: "bot-1", name: "Scout", color: "#000000", avatarSet: "", notifyOnFinish },
          group: null,
          groupId,
        }),
      },
      user: { findUnique: async () => ({ name: "Ada" }) },
      routine: { findUnique: async () => null },
      run: {
        findFirst: async () => ({
          bot: { id: "bot-1", name: "Scout", color: "#000000", avatarSet: "", notifyOnFinish },
          thread: {
            groupId,
            externalConversationId,
            externalConversation: externalConversationId ? { workspaceId, userId: "user-1" } : null,
          },
        }),
      },
    },
    events: { publishChatAlert: publish },
    notifications: { send },
  } as unknown as ExecutorDeps;
  return { value, publish, send };
}

describe("notifyRun chat alerts", () => {
  it("checks each phone recipient against the saved reply after the live alert", async () => {
    const { value, send } = deps({ members: ["user-1", "user-2"] });
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({ seq: 4, thread: { reads: [{ lastReadSeq: 4 }] } })
      .mockResolvedValueOnce({ seq: 4, thread: { reads: [{ lastReadSeq: 3 }] } })
      .mockResolvedValueOnce({ seq: 4, thread: { reads: [] } })
      .mockResolvedValueOnce(null);
    Object.assign(value.prisma, { message: { findFirst } });
    vi.useFakeTimers();
    try {
      await notifyRun(value, run, { ...message, messageId: "reply" });
      expect(findFirst).not.toHaveBeenCalled();
      const [first, second] = send.mock.calls.map(([notice]) => notice.skipPhonePush);
      const decision = first?.();
      vi.advanceTimersByTime(1499);
      expect(findFirst).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(decision).resolves.toBe(true);
      await expect(second?.()).resolves.toBe(false);
      await expect(second?.()).resolves.toBe(false);
      await expect(second?.()).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes the alert for open apps alongside the push", async () => {
    const { value, publish, send } = deps();
    await notifyRun(value, run, message);
    expect(publish).toHaveBeenCalledWith("user-1", {
      kind: "completion",
      title: "Scout finished",
      body: "The report is ready.",
      spaceId: "space-1",
      botId: "bot-1",
      threadId: "thread-1",
    });
    await expect(send.mock.calls[0]?.[0].alertPublishedAt).resolves.toBeInstanceOf(Date);
  });

  it("asks for the screen with the words of a marked date", async () => {
    const { value, publish, send } = deps();
    const body = 'Book [Friday](event:2026-12-18 "Dinner").';
    await notifyRun(value, run, { ...message, kind: "takeover", body });
    const plain = expect.objectContaining({ body: "Book Friday." });
    expect(publish).toHaveBeenCalledWith("user-1", plain);
    expect(send).toHaveBeenCalledWith(plain, expect.anything());
  });

  it("names the group a bot's alert came from", async () => {
    const { value, publish } = deps({ notifyOnFinish: false, groupId: "group-1" });
    await notifyRun(value, run, message);
    expect(publish).toHaveBeenCalledWith("user-1", expect.objectContaining({ groupId: "group-1" }));
  });

  it("publishes nothing for a muted chat", async () => {
    const { value, publish, send } = deps({ notifyOnFinish: false });
    await notifyRun(value, run, message);
    expect(publish).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("never holds up or blocks the push", async () => {
    const { value, send } = deps({ publish: vi.fn(() => new Promise<undefined>(() => {})) });
    await notifyRun(value, run, message);
    expect(send).toHaveBeenCalledOnce();
    const failing = deps({ publish: vi.fn(async () => Promise.reject(new Error("down"))) });
    await notifyRun(failing.value, run, message);
    expect(failing.send).toHaveBeenCalledOnce();
    await expect(failing.send.mock.calls[0]?.[0].alertPublishedAt).resolves.toBeNull();
  });

  it("still pushes where open apps have no alert publisher", async () => {
    const { value, send } = deps();
    delete (value.events as { publishChatAlert?: unknown }).publishChatAlert;
    await notifyRun(value, run, message);
    expect(send).toHaveBeenCalledOnce();
  });

  it("publishes even where phones have no push provider", async () => {
    const { value, publish } = deps();
    delete (value as { notifications?: unknown }).notifications;
    await notifyRun(value, run, message);
    expect(publish).toHaveBeenCalledOnce();
  });

  it("omits messageId on pushes for external team-chat threads while keeping it for direct chats", async () => {
    const direct = deps();
    await notifyRun(direct.value, run, { ...message, messageId: "msg-1" });
    expect(direct.send).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "msg-1" }),
      expect.anything(),
    );

    const teamChat = deps({ externalConversationId: "ext-conv-1" });
    await notifyRun(teamChat.value, run, { ...message, messageId: "msg-2" });
    const sent = teamChat.send.mock.calls[0]?.[0];
    expect(sent).toBeDefined();
    expect(sent).not.toHaveProperty("messageId");
    expect(sent).not.toHaveProperty("externalConversationId");
    await notifyRun(teamChat.value, run, { ...message, kind: "help" });
    expect(teamChat.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ externalConversationId: "ext-conv-1" }),
      expect.anything(),
    );
  });
});

// Ada (user-1) and Bea (user-2) share space-1; nobody else is in it.
describe("notifications in a shared Space", () => {
  const shared = ["user-1", "user-2"];
  const recipients = (send: ReturnType<typeof deps>["send"]) =>
    send.mock.calls.map(([, context]) => context.userId);

  it("tells everyone about a reply, each with their own unread count", async () => {
    const { value, publish, send } = deps({ members: shared });
    await notifyRun(value, run, message);
    expect(recipients(send).sort()).toEqual(["user-1", "user-2"]);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ badge: 2 }),
      expect.objectContaining({ userId: "user-1" }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ badge: 5 }),
      expect.objectContaining({ userId: "user-2" }),
    );
    expect(publish.mock.calls.map((call) => (call as unknown[])[0]).sort()).toEqual([
      "user-1",
      "user-2",
    ]);
  });

  it("tells only its person about a reply in a Business chat, and everyone in a channel", async () => {
    const told = async (workspaceId: string) => {
      const { value, publish, send } = deps({
        externalConversationId: "chat-1",
        workspaceId,
        members: ["user-1", "user-2"],
      });
      await notifyRun(value, run, message);
      const pushed = send.mock.calls.map(([, context]) => context.userId);
      expect((publish.mock.calls as unknown[][]).map(([userId]) => userId)).toEqual(pushed);
      return pushed;
    };
    expect(await told("biz:conn-1:bot-1")).toEqual(["user-1"]);
    expect(await told("T-1")).toEqual(["user-1", "user-2"]);
  });

  it("reaches every member of a larger Space, a few at a time", async () => {
    const many = Array.from({ length: 12 }, (_, index) => `user-${index + 1}`);
    const { value, send } = deps({ members: many });
    await notifyRun(value, run, message);
    expect(recipients(send).sort()).toEqual([...many].sort());
  });

  it("keeps a reply to another bot with the person whose run it is", async () => {
    const { value, send } = deps({ members: shared });
    await notifyRun(value, { ...run, trigger: "bot_message" }, message);
    expect(recipients(send)).toEqual(["user-1"]);
  });

  it("holds a reply for whoever snoozed the chat, but still asks its owner to answer", async () => {
    snoozing.add("user-1");
    try {
      const { value, publish, send } = deps({ members: shared });
      await notifyRun(value, run, message);
      expect(recipients(send)).toEqual(["user-2"]);
      expect(publish.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["user-2"]);

      const help = deps({ members: shared });
      await notifyRun(help.value, run, { ...message, kind: "help" });
      expect(recipients(help.send)).toEqual(["user-1"]);
    } finally {
      snoozing.clear();
    }
  });

  it("holds a reply for whoever muted the chat, and still asks its owner to answer", async () => {
    muted.set("user-2", true);
    const { value, publish, send } = deps({ members: shared });
    await notifyRun(value, run, message);
    expect(recipients(send)).toEqual(["user-1"]);
    expect(publish.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["user-1"]);

    muted.set("user-1", true);
    const help = deps({ members: shared });
    await notifyRun(help.value, run, { ...message, kind: "help" });
    expect(recipients(help.send)).toEqual(["user-1"]);
  });

  it("keeps a bot's own switch for whoever never chose, and lets each member choose", async () => {
    muted.set("user-2", false);
    const { value, send } = deps({ members: shared, notifyOnFinish: false });
    await notifyRun(value, run, message);
    expect(recipients(send)).toEqual(["user-2"]);

    // Its owner never chose, so the switch still silences their questions too.
    const help = deps({ members: shared, notifyOnFinish: false });
    await notifyRun(help.value, run, { ...message, kind: "help" });
    expect(help.send).not.toHaveBeenCalled();
  });

  it("skips whoever muted the chat when another member writes in it", async () => {
    muted.set("user-2", true);
    const { value, send } = deps({ members: [...shared, "user-3"], groupId: "group-1" });
    await notifyMemberMessage(value, {
      spaceId: "space-1",
      threadId: "thread-1",
      authorUserId: "user-1",
      text: "hello",
    });
    expect(recipients(send)).toEqual(["user-3"]);
  });

  it("asks only the person whose run it is to answer, take over, or fix a failure", async () => {
    for (const kind of ["help", "takeover", "failure"] as const) {
      const { value, publish, send } = deps({ members: shared });
      await notifyRun(value, run, { ...message, kind });
      expect(recipients(send)).toEqual(["user-1"]);
      expect(publish.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["user-1"]);
    }
  });

  it("limits pushes and live alerts to named space members", async () => {
    const { value, publish, send } = deps({ members: [...shared, "user-3"] });
    await notifyMemberMessage(value, {
      spaceId: "space-1",
      threadId: "thread-1",
      authorUserId: "user-1",
      text: "@Bea",
      alertUserIds: ["user-2", "outside"],
    });
    expect(recipients(send)).toEqual(["user-2"]);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("pushes Ada's message to Bea, never to Ada or someone outside the Space", async () => {
    const { value, publish, send } = deps({ members: shared });
    await notifyMemberMessage(value, {
      spaceId: "space-1",
      threadId: "thread-1",
      authorUserId: "user-1",
      text: "Can you plan dinner for Saturday?",
    });
    expect(recipients(send)).toEqual(["user-2"]);
    expect(send).toHaveBeenCalledWith(
      {
        kind: "completion",
        title: "Scout",
        body: "Ada: Can you plan dinner for Saturday?",
        alertPublishedAt: expect.any(Promise),
        botId: "bot-1",
        threadId: "thread-1",
        badge: 5,
      },
      expect.objectContaining({ userId: "user-2", spaceId: "space-1" }),
    );
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      "user-2",
      expect.objectContaining({ threadId: "thread-1" }),
    );
  });

  it("sends nothing for a message in a muted chat or a Space of one", async () => {
    const muted = deps({ members: shared, notifyOnFinish: false });
    await notifyMemberMessage(muted.value, {
      spaceId: "space-1",
      threadId: "thread-1",
      authorUserId: "user-1",
      text: "hello",
    });
    const alone = deps();
    await notifyMemberMessage(alone.value, {
      spaceId: "space-1",
      threadId: "thread-1",
      authorUserId: "user-1",
      text: "hello",
    });
    for (const { send, publish } of [muted, alone]) {
      expect(send).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    }
  });
});
