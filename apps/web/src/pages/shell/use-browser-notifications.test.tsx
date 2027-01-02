// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { Bot, ChatAlert } from "@rakazo/contracts";
import { TAKEOVER_COMPUTER_PENDING_STATE } from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient, spaceQueries } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { useBrowserNotifications } from "./use-browser-notifications";

type Frame = {
  type: "alert" | "roster" | "organizations" | "heartbeat";
  alert?: ChatAlert;
  chatOnly?: boolean;
  cursor?: string;
};

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static shown: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  closed = false;
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    FakeNotification.shown.push(this);
  }
  close() {
    this.closed = true;
  }
}

let streams: Array<{ push: (frame: Frame) => void; fail: (error: unknown) => void }>;
let signals: AbortSignal[];
let focused: boolean;
let visible: boolean;
let openChat: ReturnType<typeof vi.fn<(chat: Pick<ChatAlert, "botId" | "groupId">) => void>>;
let root: Root;
let hook: ReturnType<typeof useBrowserNotifications>;

function stream(): AsyncIterable<Frame> {
  const queue: Frame[] = [];
  let failure: unknown;
  let wake: Deferred | undefined;
  streams.push({
    push: (frame) => {
      queue.push(frame);
      wake?.resolve();
    },
    fail: (error) => {
      failure = error;
      wake?.resolve();
    },
  });
  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (failure) throw failure;
        wake = deferred();
        await wake.promise;
      }
    },
  };
}

const registerDesktopPush = vi.fn(async (_input: { token: string }) => ({ ok: true as const }));

const subscribe = vi.fn(
  (_input: { desktopAlerts: true } | undefined, options: { signal: AbortSignal }) => {
    signals.push(options.signal);
    return Promise.resolve(stream());
  },
);

const rpc = {
  notifications: {
    registerDesktopPush: (input: { token: string }) => registerDesktopPush(input),
    subscribe,
  },
} as unknown as Pick<RpcClient, "notifications">;

const noBots: Bot[] = [];
const photo = "/api/v1/bot-avatars/space-1/bot-b/0123456789abcdef0123456789abcdef";
const scout = {
  id: "bot-b",
  name: "Scout",
  color: photo,
  threadId: "thread-b",
  notifyOnFinish: true,
} as Bot;
const bots = [scout];
const groups: Array<{ id: string; snoozedUntil?: string | null; muted?: boolean }> = [
  { id: "group-g" },
];
const roster = { changed: vi.fn() };

type HarnessProps = { botId?: string; groupId?: string; notificationSounds?: boolean };

function Harness({ botId, groupId, notificationSounds }: HarnessProps) {
  hook = useBrowserNotifications(
    noBots,
    { current: bots },
    {
      rpc,
      activeBotId: { current: botId },
      activeGroupId: { current: groupId },
      openChat,
      notificationSounds,
      meId: "user-1",
      groupsRef: { current: groups },
      roster,
    },
  );
  return null;
}

function reply(id: string, blocks: Array<Record<string, unknown>>, threadId = "thread-b") {
  return {
    id,
    type: "thread.message.created" as const,
    threadId,
    seq: 5,
    botId: "bot-b",
    payload: { role: "bot" as const, blocks },
  };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

async function open(chat: HarnessProps) {
  act(() => root.render(<Harness {...chat} />));
  await flush();
}

async function send(alert: Partial<ChatAlert>) {
  streams.at(-1)!.push({
    type: "alert",
    alert: {
      kind: "completion",
      title: "Scout finished",
      body: "The report is ready.",
      spaceId: "space-1",
      botId: "bot-b",
      threadId: "thread-b",
      ...alert,
    },
  });
  await flush();
}

const shown = () => FakeNotification.shown.map((n) => [n.title, n.options.body, n.options.tag]);

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Notification", FakeNotification);
  FakeNotification.permission = "granted";
  FakeNotification.shown = [];
  bots[0] = scout;
  groups[0] = { id: "group-g" };
  streams = [];
  signals = [];
  focused = true;
  visible = true;
  openChat = vi.fn<(chat: Pick<ChatAlert, "botId" | "groupId">) => void>();
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
    visible ? "visible" : "hidden",
  );
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useBrowserNotifications chat alerts", () => {
  it("offers audible completions once and falls back when the panel declines or disconnects", async () => {
    const previewReply = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("closed"));
    vi.stubGlobal("rakazoDesktop", { previewReply });
    await open({ botId: "bot-a", notificationSounds: true });
    await send({});
    expect(previewReply).toHaveBeenCalledWith(
      "thread-b",
      "The report is ready.",
      "completion",
      true,
    );
    expect(shown()).toEqual([]);
    await send({ body: "Second" });
    await send({ body: "Third" });
    await send({ kind: "failure", body: "Failed" });
    expect(previewReply).toHaveBeenCalledTimes(3);
    expect(FakeNotification.shown.map((n) => [n.options.body, n.options.silent])).toEqual([
      ["Second", false],
      ["Third", false],
      ["Failed", false],
    ]);
  });

  it("keeps desktop alerts silent by default", async () => {
    vi.stubGlobal("rakazoDesktop", {});
    await open({ botId: "bot-a" });
    await send({ kind: "help" });
    expect(FakeNotification.shown[0]?.options.silent).toBe(true);
  });

  it("plays desktop alerts for all kinds when notification sounds are enabled", async () => {
    vi.stubGlobal("rakazoDesktop", {});
    await open({ botId: "bot-a" });
    await open({ botId: "bot-a", notificationSounds: true });
    await send({ kind: "completion" });
    await send({ kind: "takeover" });
    expect(FakeNotification.shown.map(({ options }) => options.silent)).toEqual([false, false]);
    expect(streams).toHaveLength(1);
  });

  it("lets the server alert sound for a backgrounded desktop's open chat", async () => {
    vi.stubGlobal("rakazoDesktop", {});
    visible = false;
    await open({ botId: "bot-b", notificationSounds: true });
    await send({ kind: "failure" });
    expect(FakeNotification.shown[0]?.options).toMatchObject({ silent: false, tag: "thread-b" });
  });

  it("leaves alerts to the main window inside Point and Ask", async () => {
    vi.stubGlobal("rakazoDesktop", { pointAsk: {} });
    await open({ botId: "bot-a" });
    await send({ kind: "takeover" });
    expect(FakeNotification.shown).toEqual([]);
  });

  it("alerts for every kind in another chat while the app is focused", async () => {
    await open({ botId: "bot-a" });
    await send({});
    await send({ kind: "help", title: "Scout needs an answer", body: "Which repo?" });
    await send({ kind: "takeover", title: "Scout needs you on the screen", body: "Log in" });
    await send({ kind: "failure", title: "Scout failed", body: "Timed out" });
    await send({ kind: "completion", body: "Second reply." });
    expect(shown()).toEqual([
      ["Scout finished", "The report is ready.", "thread-b:completion"],
      ["Scout needs an answer", "Which repo?", "thread-b:help"],
      ["Scout needs you on the screen", "Log in", "thread-b:takeover"],
      ["Scout failed", "Timed out", "thread-b:failure"],
      ["Scout finished", "Second reply.", "thread-b:completion"],
    ]);
  });

  it("opens the alerted chat when clicked", async () => {
    const focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    const show = vi.fn(async () => undefined);
    vi.stubGlobal("rakazoDesktop", { background: { show } });
    await open({ botId: "bot-a" });
    await send({ groupId: "group-g", threadId: "thread-g" });
    const [notification] = FakeNotification.shown;
    expect(notification!.options.icon).toBe(photo);
    notification!.onclick!();
    expect(focus).toHaveBeenCalled();
    expect(show).toHaveBeenCalledOnce();
    expect(openChat).toHaveBeenCalledWith(expect.objectContaining({ groupId: "group-g" }));
    expect(notification!.closed).toBe(true);
  });

  it("leaves the open chat to its own stream", async () => {
    focused = false;
    await open({ botId: "bot-b" });
    await send({ kind: "completion" });
    await send({ kind: "failure" });
    await send({ kind: "help" });
    expect(shown()).toEqual([]);
  });

  it("treats a connected conversation's alert as another chat", async () => {
    await open({ botId: "bot-b" });
    // The open bot chat follows thread-b; the conversation's reply is its own thread.
    await send({ kind: "completion", threadId: "thread-connected" });
    expect(shown()).toHaveLength(1);
    await send({ kind: "completion" });
    expect(shown()).toHaveLength(1);
  });

  it("treats a bot's alert from a group as another chat", async () => {
    await open({ botId: "bot-b" });
    await send({ groupId: "group-g", threadId: "thread-g" });
    expect(shown()).toHaveLength(1);
  });

  it("treats a bot's alert from a team-chat conversation as another chat", async () => {
    await open({ botId: "bot-b" });
    await send({ kind: "help", externalConversationId: "conv-1", threadId: "thread-c" });
    expect(shown()).toHaveLength(1);
  });

  it("skips the open group's alerts", async () => {
    focused = false;
    await open({ groupId: "group-g" });
    await send({ groupId: "group-g", threadId: "thread-g" });
    expect(shown()).toEqual([]);
  });

  it("alerts for a takeover in the open chat only when the window is in the background", async () => {
    await open({ botId: "bot-b" });
    await send({ kind: "takeover" });
    expect(shown()).toEqual([]);
    visible = false;
    await send({ kind: "takeover" });
    expect(shown()).toHaveLength(1);
  });

  it("alerts for a queued-run reminder in the open chat only when the window is in the background", async () => {
    await open({ botId: "bot-b" });
    await send({ kind: "help", attention: false });
    expect(shown()).toEqual([]);
    visible = false;
    await send({ kind: "help", attention: false });
    expect(shown()).toHaveLength(1);
  });

  it("stays silent until notifications are allowed", async () => {
    FakeNotification.permission = "default";
    await open({ botId: "bot-a" });
    await send({});
    expect(shown()).toEqual([]);
  });

  it("reconnects after the stream drops", async () => {
    vi.useFakeTimers();
    await open({ botId: "bot-a" });
    streams[0]!.push({ type: "heartbeat", cursor: "checkpoint" });
    streams[0]!.fail(new Error("network"));
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(streams).toHaveLength(2);
    expect(subscribe).toHaveBeenLastCalledWith(
      { cursor: "checkpoint", resume: { attempt: 1 } },
      expect.anything(),
    );
    await send({});
    expect(shown()).toHaveLength(1);
  });

  it.each(["roster", "organizations"] as const)(
    "refreshes Space members on %s signals",
    async (type) => {
      const key = spaceQueries("user", "other").spaces.members.list.queryKey({
        input: { spaceId: "other" },
      });
      queryClient.setQueryData(key, { spaceName: "Shared", members: [], canManage: true });
      roster.changed.mockClear();
      await open({ botId: "bot-a" });
      streams[0]!.push({ type: "roster", chatOnly: true });
      await flush();
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      streams[0]!.push({ type });
      streams[0]!.push({ type: "heartbeat" });
      await flush();
      expect(roster.changed).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      queryClient.removeQueries({ queryKey: key });
      expect(shown()).toEqual([]);
    },
  );

  it("ignores the opening roster frame on initial connect, and refreshes on later changes and reconnect", async () => {
    vi.useFakeTimers();
    roster.changed.mockClear();
    await open({ botId: "bot-a" });
    // Opening frame on initial mount races bootstrap and must not double-fetch.
    streams[0]!.push({ type: "roster" });
    await flush();
    expect(roster.changed).not.toHaveBeenCalled();
    // Subsequent roster signals on the same connection still refresh.
    streams[0]!.push({ type: "roster" });
    await flush();
    expect(roster.changed).toHaveBeenCalledTimes(1);
    // After a disconnect, the reconnect's opening roster frame catches up.
    streams[0]!.fail(new Error("network"));
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(streams).toHaveLength(2);
    streams[1]!.push({ type: "roster" });
    await flush();
    expect(roster.changed).toHaveBeenCalledTimes(2);
  });

  it("opens the chat from its own finished-run notification", async () => {
    const focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    visible = false;
    await open({ groupId: "group-g" });
    const event = {
      id: "event-1",
      type: "thread.message.created",
      threadId: "thread-g",
      seq: 5,
      botId: "bot-b",
      payload: { role: "bot", blocks: [{ type: "text", text: "The report is ready." }] },
    } as const;
    act(() => hook.notifyBrowserForEvent(event, "thread-g", 4, true, "Scout", true, "group-g"));
    const [notification] = FakeNotification.shown;
    expect(shown()).toEqual([["Scout", "The report is ready.", "thread-g"]]);
    expect(notification!.options.icon).toBe(photo);
    notification!.onclick!();
    expect(focus).toHaveBeenCalled();
    expect(openChat).toHaveBeenCalledWith({ botId: "bot-b", groupId: "group-g" });
    expect(notification!.closed).toBe(true);
  });

  it("announces a takeover once when the open chat is in the background", async () => {
    visible = false;
    await open({ botId: "bot-b" });
    const event = {
      id: "event-takeover-card",
      type: "thread.message.created" as const,
      threadId: "thread-b",
      seq: 5,
      botId: "bot-b",
      payload: {
        role: "bot" as const,
        blocks: [
          {
            kind: "computer",
            state: TAKEOVER_COMPUTER_PENDING_STATE,
            text: "Sign in to continue.",
          },
        ],
      },
    };
    act(() => hook.notifyBrowserForEvent(event, "thread-b", 4, true, "Scout", true, undefined));
    await send({
      kind: "takeover",
      title: "Scout needs you on the screen",
      body: "Sign in to continue.",
    });
    // Same tag, so the browser shows the alert in place of the card: one notification.
    expect(shown().map(([, , tag]) => tag)).toEqual(["thread-b:takeover", "thread-b:takeover"]);
    expect(shown().at(-1)).toEqual([
      "Scout needs you on the screen",
      "Sign in to continue.",
      "thread-b:takeover",
    ]);
  });

  it("closes the open chat's notifications when the shell unmounts", async () => {
    visible = false;
    await open({ botId: "bot-b" });
    const event = {
      id: "event-1",
      type: "run.failed",
      threadId: "thread-b",
      seq: 5,
      botId: "bot-b",
      payload: {},
    } as const;
    act(() => hook.notifyBrowserForEvent(event, "thread-b", 4, true, "Scout", true, undefined));
    const notification = FakeNotification.shown[0]!;
    const click = Promise.resolve().then(() => notification.onclick?.());
    act(() => root.unmount());
    await click;
    expect(notification.closed).toBe(true);
    expect(openChat).not.toHaveBeenCalled();
    root = createRoot(document.createElement("div"));
  });

  it("preserves a question and reply while permission is pending", async () => {
    FakeNotification.permission = "default";
    visible = false;
    await open({ botId: "bot-b" });
    for (const event of [
      reply("ask-pending", [{ kind: "ask", text: "Which repo?", status: "pending" }]),
      reply("reply-pending", [{ kind: "text", text: "Saturday works." }]),
    ]) {
      act(() => hook.notifyBrowserForEvent(event, "thread-b", 4, true, "Scout", true, undefined));
    }
    expect(shown()).toEqual([]);
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown().map((notification) => notification[2])).toEqual(["thread-b:ask", "thread-b"]);
  });

  it("keeps a queued-run reminder from replacing a held question", async () => {
    FakeNotification.permission = "default";
    visible = false;
    await open({ groupId: "group-g" });
    await send({ kind: "help", title: "Scout asks", body: "Which repo?", attention: true });
    await send({
      kind: "help",
      title: "Still waiting",
      body: "The work is queued.",
      attention: false,
    });
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown().map((notification) => notification[1])).toEqual([
      "Which repo?",
      "The work is queued.",
    ]);
  });

  it("drops a notification held for permission when the shell unmounts first", async () => {
    FakeNotification.permission = "default";
    visible = false;
    await open({ botId: "bot-b" });
    const event = {
      id: "event-1",
      type: "run.failed",
      threadId: "thread-b",
      seq: 5,
      botId: "bot-b",
      payload: {},
    } as const;
    act(() => hook.notifyBrowserForEvent(event, "thread-b", 4, true, "Scout", true, undefined));
    act(() => root.unmount());
    FakeNotification.permission = "granted";
    hook.flushPendingBrowserNotifications();
    expect(shown()).toEqual([]);
    root = createRoot(document.createElement("div"));
  });

  it("stays quiet for an ordinary reply in a snoozed open chat, and still announces a question", async () => {
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const earlier = new Date(Date.now() - 60 * 1000).toISOString();
    visible = false;
    bots[0] = { ...scout, snoozedUntil: later };
    groups[0] = { id: "group-g", snoozedUntil: later };
    await open({ botId: "bot-b" });
    act(() =>
      hook.notifyBrowserForEvent(
        reply("plain-bot", [{ kind: "text", text: "The report is ready." }]),
        "thread-b",
        4,
        true,
        "Scout",
        true,
        undefined,
      ),
    );
    act(() =>
      hook.notifyBrowserForEvent(
        reply("plain-group", [{ kind: "text", text: "Saturday works." }], "thread-g"),
        "thread-g",
        4,
        true,
        "Scout",
        true,
        "group-g",
      ),
    );
    expect(shown()).toEqual([]);
    act(() =>
      hook.notifyBrowserForEvent(
        reply("ask-bot", [{ kind: "ask", text: "Which repo?", status: "pending" }]),
        "thread-b",
        4,
        true,
        "Scout",
        true,
        undefined,
      ),
    );
    act(() =>
      hook.notifyBrowserForEvent(
        reply("ask-group", [{ kind: "ask", text: "Which day?", status: "pending" }], "thread-g"),
        "thread-g",
        4,
        true,
        "Scout",
        true,
        "group-g",
      ),
    );
    expect(shown().map((row) => row[2])).toEqual(["thread-b:ask", "thread-g:ask"]);
    bots[0] = { ...scout, snoozedUntil: earlier };
    groups[0] = { id: "group-g", snoozedUntil: earlier };
    act(() =>
      hook.notifyBrowserForEvent(
        reply("woke-bot", [{ kind: "text", text: "Awake again." }]),
        "thread-b",
        4,
        true,
        "Scout",
        true,
        undefined,
      ),
    );
    expect(shown().map((row) => row[1])).toContain("Awake again.");
  });

  it("shows a muted open chat's attention alert from the server, not a completion", async () => {
    visible = false;
    bots[0] = {
      id: "bot-b",
      name: "Scout",
      threadId: "thread-b",
      notifyOnFinish: false,
      muted: true,
    } as Bot;
    await open({ botId: "bot-b" });
    await send({ kind: "completion" });
    expect(shown()).toEqual([]);
    await send({ kind: "help" });
    expect(shown()).toHaveLength(1);
  });

  it("holds a muted open chat's alert until permission is granted", async () => {
    FakeNotification.permission = "default";
    visible = false;
    bots[0] = {
      id: "bot-b",
      name: "Scout",
      threadId: "thread-b",
      notifyOnFinish: false,
      muted: true,
    } as Bot;
    await open({ botId: "bot-b" });
    await send({ kind: "help" });
    expect(shown()).toEqual([]);
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown()).toHaveLength(1);
  });

  it("drops a held alert when the chat is muted before permission arrives", async () => {
    FakeNotification.permission = "default";
    visible = false;
    await open({ botId: "bot-b" });
    await send({ kind: "completion", threadId: "thread-connected" });
    bots[0] = {
      id: "bot-b",
      name: "Scout",
      threadId: "thread-b",
      notifyOnFinish: false,
      muted: true,
    } as Bot;
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown()).toEqual([]);
  });

  it("drops a live alert for a muted chat that is not on screen", async () => {
    visible = false;
    bots[0] = {
      id: "bot-b",
      name: "Scout",
      threadId: "thread-b",
      notifyOnFinish: false,
      muted: true,
    } as Bot;
    await open({ botId: "bot-b" });
    await send({ kind: "completion", threadId: "thread-connected" });
    expect(shown()).toEqual([]);
  });

  it("keeps a held connected reply when the bot's own chat is snoozed", async () => {
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    FakeNotification.permission = "default";
    visible = false;
    await open({ botId: "bot-b" });
    await send({ kind: "completion", threadId: "thread-connected" });
    bots[0] = {
      id: "bot-b",
      name: "Scout",
      threadId: "thread-b",
      notifyOnFinish: true,
      snoozedUntil: later,
    } as Bot;
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown()).toHaveLength(1);
  });

  it("keeps held alerts when the permission answer is still default", async () => {
    FakeNotification.permission = "default";
    visible = false;
    await open({ botId: "bot-b" });
    await send({ kind: "help", threadId: "thread-connected" });
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown()).toEqual([]);
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown()).toHaveLength(1);
  });

  it("stays quiet for a muted open chat while it is on screen", async () => {
    visible = true;
    bots[0] = {
      id: "bot-b",
      name: "Scout",
      threadId: "thread-b",
      notifyOnFinish: false,
      muted: true,
    } as Bot;
    await open({ botId: "bot-b" });
    await send({ kind: "help" });
    expect(shown()).toEqual([]);
  });

  it("drops a group alert queued for permission when the group is muted meanwhile", async () => {
    FakeNotification.permission = "default";
    visible = false;
    groups[0] = { id: "group-g", muted: false };
    await open({ botId: "bot-b" });
    act(() =>
      hook.notifyBrowserForEvent(
        reply("held-group", [{ kind: "text", text: "Ready." }], "thread-g"),
        "thread-g",
        4,
        true,
        "Scout",
        true,
        "group-g",
      ),
    );
    groups[0] = { id: "group-g", muted: true };
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown()).toEqual([]);
  });

  it("drops a reply queued for permission when the chat is snoozed before permission arrives", async () => {
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    FakeNotification.permission = "default";
    visible = false;
    await open({ botId: "bot-b" });
    act(() =>
      hook.notifyBrowserForEvent(
        reply("held", [{ kind: "text", text: "Still working." }]),
        "thread-b",
        4,
        true,
        "Scout",
        true,
        undefined,
      ),
    );
    bots[0] = { ...scout, snoozedUntil: later };
    FakeNotification.permission = "granted";
    act(() => hook.flushPendingBrowserNotifications());
    expect(shown()).toEqual([]);
  });

  it("closes the stream when the shell unmounts", async () => {
    await open({ botId: "bot-a" });
    act(() => root.unmount());
    expect(signals[0]!.aborted).toBe(true);
    root = createRoot(document.createElement("div"));
  });
});

describe("useBrowserNotifications desktop push", () => {
  it("registers the desktop app's token and opens the chat a notification launched it for", async () => {
    registerDesktopPush.mockClear();
    vi.stubGlobal("rakazoDesktop", {
      push: {
        token: async () => "d".repeat(64),
        takeOpened: async () => ({ botId: "bot-b", threadId: "thread-b", spaceId: "space-2" }),
      },
    });
    await open({ botId: "bot-a" });
    expect(subscribe).toHaveBeenLastCalledWith(
      { desktopAlerts: true, cursor: "", resume: { attempt: 0, reason: "initial" } },
      expect.anything(),
    );
    expect(registerDesktopPush).toHaveBeenCalledWith({ token: "d".repeat(64) });
    // The Space travels with it: the shell switches Space when it is not its own.
    expect(openChat).toHaveBeenCalledWith({
      botId: "bot-b",
      threadId: "thread-b",
      spaceId: "space-2",
    });
  });

  it("opens a launch click once when the shell remounts during the read", async () => {
    const click = deferred<{ botId: string; threadId: string; spaceId: string }>();
    const takeOpened = vi.fn(() => click.promise);
    vi.stubGlobal("rakazoDesktop", { push: { token: async () => null, takeOpened } });
    await open({ botId: "bot-a" });
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    await open({ botId: "bot-a" });
    const chat = { botId: "bot-b", threadId: "thread-b", spaceId: "space-2" };
    await act(async () => click.resolve(chat));
    expect(takeOpened).toHaveBeenCalledOnce();
    expect(openChat).toHaveBeenCalledExactlyOnceWith(chat);
  });

  it("registers nothing for a desktop build without push", async () => {
    registerDesktopPush.mockClear();
    vi.stubGlobal("rakazoDesktop", {
      push: { token: async () => null, takeOpened: async () => null },
    });
    await open({ botId: "bot-a" });
    expect(registerDesktopPush).not.toHaveBeenCalled();
    expect(openChat).not.toHaveBeenCalled();
  });

  it("retries a registration the server could not take, and stops at a permanent refusal", async () => {
    vi.useFakeTimers();
    registerDesktopPush.mockReset();
    registerDesktopPush
      .mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status: 503 }))
      .mockResolvedValue({ ok: true });
    vi.stubGlobal("rakazoDesktop", {
      push: { token: async () => "d".repeat(64), takeOpened: async () => null },
    });
    await open({ botId: "bot-a" });
    expect(registerDesktopPush).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(registerDesktopPush).toHaveBeenCalledTimes(2);

    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    registerDesktopPush.mockReset();
    registerDesktopPush.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
    await open({ botId: "bot-a" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(registerDesktopPush).toHaveBeenCalledTimes(1);
  });
});
