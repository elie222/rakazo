// @vitest-environment ctrl-dom
import type { Bot, Group } from "@rakazo/contracts";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useChatRead } from "./use-chat-read";

type Request = {
  kind: "markRead" | "markUnread";
  input: { botId?: string; groupId?: string; messageId?: string; displayedSeq?: number };
  resolve: (unread?: boolean) => void;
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
        resolve: (unread = false) =>
          resolve(kind === "markRead" ? { unreadAfterSeq: 5, unread } : {}),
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

async function settle(index: number) {
  await flush();
  requests[index]!.resolve();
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

it("drops focus reads queued before the chat shell unmounts", async () => {
  await open({ active: botA });
  await focus();
  act(() => root.render(null));
  await settle(0);
  expect(sent()).toEqual([["markRead", botA.id]]);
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

it.each([1, 2])("keeps the successful message hold when mark %i fails", async (failed) => {
  await open({ group: groupG });
  await settle(0);
  latest.read.markGroupUnreadFrom(groupG.id, "first");
  latest.read.markGroupUnreadFrom(groupG.id, "second");
  for (const index of [1, 2]) {
    await flush();
    if (index === failed) requests[index]!.reject(new Error("offline"));
    else requests[index]!.resolve();
  }
  await flush();
  await focus();
  expect(sent()).toHaveLength(3);
  expect(latest.read.markedUnreadMessageId).toBe(failed === 1 ? "second" : "first");
});

it.each(["bot", "group"])("keeps an old message cleared after a %s list toggle", async (kind) => {
  const bot = kind === "bot";
  await open(bot ? { active: botA } : { group: groupG });
  await settle(0);
  const toggle = (unread: boolean) => {
    if (!bot) latest.read.toggleGroupUnread(groupG.id, unread);
    else if (unread) void latest.read.markBotUnread(botA.id);
    else void latest.read.markBotRead(botA.id);
  };
  act(() => toggle(true));
  await settle(1);
  if (bot) void latest.read.markBotUnread(botA.id, "earlier");
  else latest.read.markGroupUnreadFrom(groupG.id, "earlier");
  await flush();
  act(() => toggle(false));
  await settle(2);
  await settle(3);
  act(() => toggle(true));
  await settle(4);
  expect(latest.read.markedUnreadMessageId).toBeUndefined();
});

it("clears the unread dot optimistically before threads.get or markRead resolves", async () => {
  await open({ active: botA, seq: null });
  expect(latest.bots.find((bot) => bot.id === botA.id)?.unread).toBe(false);
  expect(sent()).toEqual([]);

  await open({ active: botA, seq: 10 });
  expect(sent()).toEqual([["markRead", "bot-a"]]);
  expect(latest.bots.find((bot) => bot.id === botA.id)?.unread).toBe(false);

  // If the server says a newer message arrived beyond displayedSeq, reconcile accurately.
  requests[0]!.resolve(true);
  await flush();
  expect(latest.bots.find((bot) => bot.id === botA.id)?.unread).toBe(true);
});

it("restores unread state when an optimistic read fails or is abandoned before transcript loads", async () => {
  await open({ active: botA, seq: null });
  expect(latest.bots.find((bot) => bot.id === botA.id)?.unread).toBe(false);
  // Leave chat before threads.get returns: unread dot must be restored.
  await open({ active: botB, seq: 10 });
  expect(latest.bots.find((bot) => bot.id === botA.id)?.unread).toBe(true);

  // Reopen botA with transcript loaded, then fail markRead: unread dot must be restored.
  await open({ active: botA, seq: 10 });
  expect(latest.bots.find((bot) => bot.id === botA.id)?.unread).toBe(false);
  requests[requests.length - 1]!.reject(new Error("offline"));
  await flush();
  expect(latest.bots.find((bot) => bot.id === botA.id)?.unread).toBe(true);
});
