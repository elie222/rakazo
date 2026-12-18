// @vitest-environment jsdom
import type { Bot, Group } from "@rakazo/contracts";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useChatRead } from "./use-chat-read";

type MarkReadAnswer = {
  unreadAfterSeq: number | null;
  unread?: boolean;
  firstUnreadMessageId?: string | null;
};

type Request = {
  kind: "markRead" | "markUnread";
  input: {
    botId?: string;
    groupId?: string;
    messageId?: string;
    displayedSeq?: number;
    includeFirstUnread?: boolean;
  };
  resolve: (value?: boolean | MarkReadAnswer) => void;
  reject: (error: Error) => void;
};

const botA = { id: "bot-a", threadId: "thread-bot-a", unread: true } as Bot;
const botB = { id: "bot-b", threadId: "thread-bot-b", unread: false } as Bot;
const groupG = { id: "group-g", threadId: "thread-group-g", unread: true } as Group;

let requests: Request[];
let focused: boolean;
let root: Root;
let latest: {
  read: ReturnType<typeof useChatRead>;
  bots: Bot[];
  groups: Group[];
};

function request(kind: Request["kind"]) {
  return (input: Request["input"]) =>
    new Promise((resolve, reject) => {
      requests.push({
        kind,
        input,
        resolve: (value = false) => {
          if (kind !== "markRead") {
            resolve({});
            return;
          }
          resolve(typeof value === "boolean" ? { unreadAfterSeq: 5, unread: value } : value);
        },
        reject,
      });
    });
}

const rpc = {
  threads: { markRead: request("markRead"), markUnread: request("markUnread") },
} as unknown as ReturnType<typeof createSpaceRpc>;

type Chat = { active?: Bot; group?: Group; hidden?: boolean; seq?: number | null };
function Harness({ active, group, hidden, seq = 10 }: Chat) {
  const [bots, setBots] = useState([botA, botB]);
  const [groups, setGroups] = useState([groupG]);
  const threadId = (active ?? group)!.threadId;
  const read = useChatRead({
    snapshot:
      seq === null
        ? null
        : {
            threadId,
            messages: [
              {
                id: "message",
                threadId,
                seq,
                role: "bot",
                blocks: [],
                createdAt: "2026-01-01T00:00:00Z",
              },
            ],
          },
    rpc,
    active,
    groupId: group?.id,
    activeGroup: group,
    hidden,
    snoozeNow: 0,
    setBots,
    setGroups,
  });
  latest = { read, bots, groups };
  return null;
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

async function open(chat: Chat) {
  act(() => root.render(<Harness {...chat} />));
  await flush();
}

async function settle(index: number, value?: boolean | MarkReadAnswer) {
  await flush();
  requests[index]!.resolve(value);
  await flush();
}

async function focus() {
  act(() => window.dispatchEvent(new Event("focus")));
  await flush();
}

const sent = () => requests.map(({ kind, input }) => [kind, input.botId ?? input.groupId]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  requests = [];
  focused = true;
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useChatRead automatic reads", () => {
  it("waits for the transcript to open when only the composer has focus", async () => {
    await open({ active: botA, hidden: true });
    await focus();
    await flush();
    expect(sent()).toEqual([]);
    await open({ active: botA });
    expect(sent()).toEqual([["markRead", botA.id]]);
  });

  it.each([{ active: botA }, { group: groupG }])(
    "reads only the displayed page after a jump, then catches up",
    async (chat) => {
      await open({ ...chat, seq: null });
      await focus();
      expect(requests).toHaveLength(0);
      await open({ ...chat, seq: 7 });
      expect(requests[0]?.input.displayedSeq).toBe(7);
      requests[0]!.resolve(true);
      await flush();
      expect(("group" in chat ? latest.groups : latest.bots)[0]?.unread).toBe(true);
      await open({ ...chat, seq: 42 });
      expect(requests[1]?.input.displayedSeq).toBe(42);
      await settle(1);
      expect(("group" in chat ? latest.groups : latest.bots)[0]?.unread).toBe(false);
    },
  );

  it("reads an open bot and clears its unread flag", async () => {
    await open({ active: botA });
    expect(sent()).toEqual([["markRead", "bot-a"]]);
    await settle(0);
    expect(latest.bots.find((bot) => bot.id === "bot-a")?.unread).toBe(false);
    expect(latest.read.unreadAfterSeq).toBe(5);
  });

  it("skips a queued bot read once the window loses focus", async () => {
    await open({ active: botA });
    await focus();
    focused = false;
    await settle(0);
    expect(sent()).toEqual([["markRead", "bot-a"]]);
  });

  it("skips a queued bot read once the user opens another chat", async () => {
    await open({ active: botA });
    await focus();
    await open({ active: botB });
    await settle(0);
    expect(sent()).toEqual([
      ["markRead", "bot-a"],
      ["markRead", "bot-b"],
    ]);
  });

  it("skips a queued group read once the window loses focus", async () => {
    await open({ group: groupG });
    await open({ group: groupG, seq: 11 });
    focused = false;
    await settle(0);
    expect(sent()).toEqual([["markRead", "group-g"]]);
  });

  it("skips a queued group read once the user opens another chat", async () => {
    await open({ group: groupG });
    await open({ group: groupG, seq: 11 });
    await open({ active: botB });
    await settle(0);
    expect(sent()).toEqual([
      ["markRead", "group-g"],
      ["markRead", "bot-b"],
    ]);
  });
});

describe("useChatRead Mark as Unread", () => {
  it("leaves a group marked unread alone until it is opened again, like a bot", async () => {
    await open({ group: groupG });
    await settle(0);
    act(() => latest.read.markGroupUnreadFrom("group-g", "message-1"));
    await settle(1);
    expect(latest.groups[0]?.unread).toBe(true);
    expect(latest.read.markedUnreadMessageId).toBe("message-1");

    await open({ group: groupG, seq: 11 });
    await flush();
    expect(sent()).toEqual([
      ["markRead", "group-g"],
      ["markUnread", "group-g"],
    ]);

    await open({ active: botB });
    await open({ group: groupG });
    expect(sent().at(-1)).toEqual(["markRead", "group-g"]);
  });

  it("queues a bot's unread write behind its read and skips reads queued before the hold", async () => {
    await open({ active: botA });
    await focus();
    const unread = latest.read.markBotUnread("bot-a", "message-1");
    await flush();
    expect(sent()).toEqual([["markRead", "bot-a"]]);

    await settle(0);
    expect(sent()).toEqual([
      ["markRead", "bot-a"],
      ["markUnread", "bot-a"],
    ]);
    await settle(1);
    await act(() => unread);
    expect(latest.bots.find((bot) => bot.id === "bot-a")?.unread).toBe(true);
    expect(latest.read.markedUnreadMessageId).toBe("message-1");
  });

  it("queues a group's unread write behind its read and skips reads queued before the hold", async () => {
    await open({ group: groupG });
    await open({ group: groupG, seq: 11 });
    act(() => latest.read.markGroupUnreadFrom("group-g", "message-1"));
    await flush();
    expect(sent()).toEqual([["markRead", "group-g"]]);

    await settle(0);
    expect(sent()).toEqual([
      ["markRead", "group-g"],
      ["markUnread", "group-g"],
    ]);
  });

  it("never lets an automatic read's answer clear the hold; an explicit read does", async () => {
    await open({ active: botA });
    const unread = latest.read.markBotUnread("bot-a");
    await settle(0);
    await settle(1);
    await act(() => unread);
    expect(latest.bots.find((bot) => bot.id === "bot-a")?.unread).toBe(true);

    await focus();
    expect(sent()).toHaveLength(2);

    const read = latest.read.markBotRead("bot-a");
    await flush();
    await settle(2);
    await act(() => read);
    expect(latest.bots.find((bot) => bot.id === "bot-a")?.unread).toBe(false);
    await focus();
    expect(sent().at(-1)).toEqual(["markRead", "bot-a"]);
    expect(sent()).toHaveLength(4);
  });

  it("drops a group's hold when its chat-list Mark as Unread fails", async () => {
    await open({ group: groupG });
    await settle(0);
    act(() => latest.read.toggleGroupUnread("group-g", true));
    await flush();
    requests[1]!.reject(new Error("offline"));
    await flush();
    expect(latest.groups[0]?.unread).toBe(false);

    await open({ group: groupG, seq: 11 });
    await flush();
    expect(sent().at(-1)).toEqual(["markRead", "group-g"]);
  });

  it("keeps a group's hold when its chat-list Mark as Unread succeeds", async () => {
    await open({ group: groupG });
    await settle(0);
    act(() => latest.read.toggleGroupUnread("group-g", true));
    await flush();
    await settle(1);
    expect(latest.groups[0]?.unread).toBe(true);

    await open({ group: groupG, seq: 11 });
    await flush();
    expect(sent()).toHaveLength(2);
  });
});

describe("useChatRead readBoundary and includeFirstUnread", () => {
  it("sends includeFirstUnread only on the first open-visit read and omits it on follow-up and manual reads", async () => {
    await open({ active: botA, seq: 7 });
    expect(requests[0]?.input).toEqual({
      botId: "bot-a",
      displayedSeq: 7,
      includeFirstUnread: true,
    });
    await settle(0, { unreadAfterSeq: 5, unread: true, firstUnreadMessageId: "m6" });
    expect(latest.read.readBoundary).toEqual({
      visit: 1,
      seq: 5,
      order: 1,
      firstUnreadMessageId: "m6",
    });

    await open({ active: botA, seq: 42 });
    expect(requests[1]?.input).toEqual({ botId: "bot-a", displayedSeq: 42 });
    await settle(1, { unreadAfterSeq: 7, unread: false });
    expect(latest.read.readBoundary).toEqual({
      visit: 1,
      seq: 5,
      order: 1,
      firstUnreadMessageId: "m6",
    });

    await focus();
    expect(requests[2]?.input).toEqual({ botId: "bot-a", displayedSeq: 42 });
    await settle(2, { unreadAfterSeq: null, unread: false });

    const manualBot = latest.read.markBotRead("bot-a");
    await flush();
    expect(requests[3]?.input).toEqual({ botId: "bot-a" });
    await settle(3, { unreadAfterSeq: null, unread: false });
    await act(() => manualBot);

    act(() => latest.read.toggleGroupUnread("group-g", false));
    await flush();
    expect(requests[4]?.input).toEqual({ groupId: "group-g" });
    await settle(4, { unreadAfterSeq: null, unread: false });
  });

  it("retries includeFirstUnread after an initial read fails before any boundary settles", async () => {
    await open({ active: botA, seq: 10 });
    expect(requests[0]?.input.includeFirstUnread).toBe(true);
    requests[0]!.reject(new Error("offline"));
    await flush();
    expect(latest.read.readBoundary).toBeNull();

    await focus();
    expect(requests[1]?.input.includeFirstUnread).toBe(true);
    await settle(1, { unreadAfterSeq: 5, unread: false, firstUnreadMessageId: "m6" });
    expect(latest.read.readBoundary).toEqual({
      visit: 1,
      seq: 5,
      order: 2,
      firstUnreadMessageId: "m6",
    });

    await focus();
    expect(requests[2]?.input.includeFirstUnread).toBeUndefined();
    await settle(2, { unreadAfterSeq: null, unread: false });
  });

  it("preserves the first read boundary when a later displayedSeq read settles out of order", async () => {
    vi.useFakeTimers();
    try {
      await open({ active: botA, seq: 7 });
      expect(requests[0]?.input).toEqual({
        botId: "bot-a",
        displayedSeq: 7,
        includeFirstUnread: true,
      });

      await open({ active: botA, seq: 42 });
      expect(requests).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(requests).toHaveLength(2);
      expect(requests[1]?.input).toEqual({ botId: "bot-a", displayedSeq: 42 });

      // Request 2 answers first; request 1 (earlier order) answers later and wins.
      await settle(1, { unreadAfterSeq: 12, unread: false });
      expect(latest.read.readBoundary).toEqual({ visit: 1, seq: 12, order: 2 });

      await settle(0, { unreadAfterSeq: 5, unread: true, firstUnreadMessageId: "m6" });
      expect(latest.read.readBoundary).toEqual({
        visit: 1,
        seq: 5,
        order: 1,
        firstUnreadMessageId: "m6",
      });
      expect(latest.bots.find((bot) => bot.id === "bot-a")?.unread).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{ active: botA }, { group: groupG }])(
    "keeps sidebar unread at the highest settled order when a delayed >10s order-1 read arrives late (M6)",
    async (chat) => {
      vi.useFakeTimers();
      try {
        await open({ ...chat, seq: 7 });
        await open({ ...chat, seq: 42 });
        expect(requests).toHaveLength(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(requests).toHaveLength(2);

        // Order-2 settles first and marks the chat read in the sidebar.
        await settle(1, { unreadAfterSeq: 12, unread: false });
        expect(("group" in chat ? latest.groups : latest.bots)[0]?.unread).toBe(false);

        // Delayed order-1 arrives with unread: true — updates readBoundary to earliest frontier
        // without flipping sidebar unread back to true.
        await settle(0, { unreadAfterSeq: 5, unread: true, firstUnreadMessageId: "m6" });
        expect(latest.read.readBoundary).toEqual({
          visit: 1,
          seq: 5,
          order: 1,
          firstUnreadMessageId: "m6",
        });
        expect(("group" in chat ? latest.groups : latest.bots)[0]?.unread).toBe(false);

        // Explicit clear (order: 0) still clears the read boundary afterwards.
        act(() => latest.read.clearReadBoundary());
        expect(latest.read.readBoundary).toEqual({
          visit: 1,
          seq: null,
          firstUnreadMessageId: null,
          order: 0,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("blocks a late in-flight read from resurrecting a cleared boundary and drops stale visits", async () => {
    await open({ active: botA, seq: 10 });
    act(() => latest.read.clearReadBoundary());
    expect(latest.read.readBoundary).toEqual({
      visit: 1,
      seq: null,
      firstUnreadMessageId: null,
      order: 0,
    });
    await settle(0, { unreadAfterSeq: 5, unread: false, firstUnreadMessageId: "m6" });
    expect(latest.read.readBoundary).toEqual({
      visit: 1,
      seq: null,
      firstUnreadMessageId: null,
      order: 0,
    });

    await open({ active: botB, seq: 10 });
    await open({ group: groupG, seq: 10 });
    await settle(1, { unreadAfterSeq: 4, unread: false, firstUnreadMessageId: "b5" });
    expect(latest.read.readBoundary).toBeNull();
    await settle(2, { unreadAfterSeq: 20, unread: false, firstUnreadMessageId: "g21" });
    expect(latest.read.readBoundary).toEqual({
      visit: 3,
      seq: 20,
      order: 1,
      firstUnreadMessageId: "g21",
    });
  });
});
