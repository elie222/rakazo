// @vitest-environment ctrl-dom

import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileMessage } from "../api/mobile-types";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  focused: true,
}));

vi.mock("expo-router", () => {
  // Real `useNavigation()` returns a stable object; keep the mock stable too so effect deps
  // only change for real inputs.
  let navigation: { isFocused: () => boolean } | undefined;
  return {
    useNavigation: () => (navigation ??= { isFocused: () => state.focused }),
  };
});
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  AppState: { currentState: "active" },
}));
vi.mock("../api/api", () => ({ rpc: state.rpc, selectedSpaceId: () => "s" }));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../notifications/live-notifications", () => ({
  dismissThreadNotifications: vi.fn(async () => {}),
}));
vi.mock("../api/user-error", () => ({ errorText: (_: unknown, fallback: string) => fallback }));

import { useInboxReads, writeInboxSwipe } from "../inbox/inbox-reads";
import { applyUnreadOverrides } from "../inbox/inbox-swipe";
import { useThreadRead } from "./thread-read";

type ThreadRead = ReturnType<typeof useThreadRead>;
type Props = {
  botId?: string;
  groupId?: string;
  focused: boolean;
  displayedSeq?: number;
  snapshotReady?: boolean;
  hasNewerMessages?: boolean;
};

let root: Root;
let latest: ThreadRead;

let dispatch: ReturnType<typeof useInboxReads>["dispatch"];
let overrides: ReadonlyMap<string, boolean>;

function Probe(props: Props) {
  ({ unreadOverrides: overrides, dispatch } = useInboxReads());
  latest = useThreadRead({ ...props, readOnly: false });
  return null;
}

const render = (props: Props) => act(() => root.render(createElement(Probe, props)));
const flush = () => act(async () => {});

const message = { id: "message-1" } as MobileMessage;
const calls = (method: string) => state.rpc.mock.calls.filter(([name]) => name === method).length;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.rpc.mockReset();
  state.alert.mockReset();
  state.focused = true;
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("starts a fresh read visit when a retained thread regains focus", async () => {
  state.rpc.mockResolvedValue({ unreadAfterSeq: 3 });
  render({ botId: "bot-1", focused: true });
  const initialVisit = latest.readVisit.current.visit;
  act(() => latest.markReadIfVisible());
  await flush();
  expect(latest.readBoundary).toEqual({ visit: initialVisit, seq: 3 });
  expect(latest.readVisibleTarget.current).toBe("bot-1");

  // Re-rendering while focused, or blurring, keeps the visit.
  render({ botId: "bot-1", focused: true });
  expect(latest.readVisit.current.visit).toBe(initialVisit);
  render({ botId: "bot-1", focused: false });
  expect(latest.readVisit.current.visit).toBe(initialVisit);

  // Regaining focus is a new visit: the chat is read again and the divider follows that answer.
  render({ botId: "bot-1", focused: true });
  const returnedVisit = latest.readVisit.current.visit;
  expect(returnedVisit).toBe(initialVisit + 1);
  expect(latest.readVisibleTarget.current).toBeNull();
  state.rpc.mockResolvedValue({ unreadAfterSeq: null });
  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(2);
  expect(latest.readBoundary).toEqual({ visit: returnedVisit, seq: null });

  // Opening another chat is also a new visit.
  render({ botId: "bot-2", focused: true });
  expect(latest.readVisit.current.visit).toBe(returnedVisit + 1);
});

it("holds a chat marked unread from a message for that visit only", async () => {
  state.rpc.mockResolvedValue({});
  render({ botId: "bot-1", focused: true });
  act(() => latest.markUnreadFrom(message));
  await flush();
  expect(state.rpc).toHaveBeenCalledWith("threads/markUnread", {
    botId: "bot-1",
    messageId: "message-1",
  });
  expect(latest.markedUnreadMessageId).toBe("message-1");

  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(0);

  // Coming back to the chat is a new visit, so it is read again.
  render({ botId: "bot-1", focused: false });
  render({ botId: "bot-1", focused: true });
  expect(latest.markedUnreadMessageId).toBeUndefined();
  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(1);
});

it("sends the unread write through the chat's read queue and skips queued reads while held", async () => {
  const firstRead = deferred<{ unreadAfterSeq: number }>();
  state.rpc.mockImplementation((method: string) =>
    method === "threads/markRead" && calls("threads/markRead") === 1
      ? firstRead.promise
      : Promise.resolve({}),
  );
  render({ groupId: "group-1", focused: true });
  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(1);

  // A new visit queues another read behind the first, then the user marks the chat unread.
  render({ groupId: "group-1", focused: false });
  render({ groupId: "group-1", focused: true });
  act(() => latest.markReadIfVisible());
  act(() => latest.markUnreadFrom(message));
  await flush();
  expect(calls("threads/markUnread")).toBe(0);

  firstRead.resolve({ unreadAfterSeq: 4 });
  await flush();
  // The queued read saw the hold and skipped; the unread write ran after the first read.
  expect(state.rpc.mock.calls.map(([method]) => method)).toEqual([
    "threads/markRead",
    "threads/markUnread",
  ]);
  expect(state.rpc).toHaveBeenLastCalledWith("threads/markUnread", {
    groupId: "group-1",
    messageId: "message-1",
  });
});

it("keeps a newer unread request held when the first request fails", async () => {
  const first = deferred();
  const second = deferred<{ ok: boolean }>();
  state.rpc.mockResolvedValue({ unread: false });
  render({ botId: "a", focused: true, displayedSeq: 4 });
  await flush();
  state.rpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  act(() => latest.markUnreadFrom(message));
  await flush();
  act(() => latest.markUnreadFrom({ ...message, id: "message-2" }));
  first.reject(new Error("offline"));
  await flush();
  render({ botId: "a", focused: true, displayedSeq: 5 });
  second.resolve({ ok: true });
  await flush();
  expect(latest.markedUnreadMessageId).toBe("message-2");
  expect(calls("threads/markRead")).toBe(1);
  expect(overrides.get("bot:a")).toBe(true);
});

it("keeps a confirmed unread when moving it to another message fails", async () => {
  state.rpc.mockResolvedValue({ unread: false });
  render({ botId: "a", focused: true, displayedSeq: 4 });
  await flush();
  act(() => latest.markUnreadFrom(message));
  await flush();
  state.rpc.mockRejectedValueOnce(new Error("offline"));
  act(() => latest.markUnreadFrom({ ...message, id: "message-2" }));
  await flush();
  render({ botId: "a", focused: true, displayedSeq: 5 });
  await flush();
  expect(latest.markedUnreadMessageId).toBe(message.id);
  expect(calls("threads/markRead")).toBe(1);
});

it("releases the hold and alerts when marking unread fails", async () => {
  state.rpc.mockImplementation((method: string) =>
    method === "threads/markUnread" ? Promise.reject(new Error("offline")) : Promise.resolve({}),
  );
  render({ botId: "bot-1", focused: true });
  act(() => latest.markUnreadFrom(message));
  await flush();
  expect(state.alert).toHaveBeenCalledWith("Could not update chat", "Try again.");
  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(1);
});

it("acknowledges messages rendered during a failed unread request", async () => {
  const manual = deferred();
  state.rpc.mockResolvedValue({ unread: false });
  render({ botId: "a", focused: true, displayedSeq: 4 });
  await flush();
  state.rpc.mockReturnValueOnce(manual.promise);
  act(() => latest.markUnreadFrom(message));
  await flush();
  render({ botId: "a", focused: true, displayedSeq: 5 });
  expect(calls("threads/markRead")).toBe(1);
  manual.reject(new Error("offline"));
  await flush();
  expect(state.rpc).toHaveBeenLastCalledWith("threads/markRead", { botId: "a", displayedSeq: 5 });
});

it("sends the displayed frontier as displayedSeq so a cached transcript cannot over-read (#8449)", async () => {
  state.rpc.mockResolvedValue({ unreadAfterSeq: 10 });
  render({ botId: "bot-1", focused: true, displayedSeq: 10 });
  act(() => latest.markReadIfVisible());
  await flush();
  expect(state.rpc).toHaveBeenCalledWith("threads/markRead", { botId: "bot-1", displayedSeq: 10 });
});

it("acknowledges again when the rendered frontier advances while the chat stays visible", async () => {
  state.rpc.mockResolvedValue({ unreadAfterSeq: 10 });
  render({ botId: "bot-1", focused: true, displayedSeq: 10 });
  await flush();
  // The focus/effect ack at seq 10 is deduplicated; advance the rendered frontier to 11.
  state.rpc.mockResolvedValue({ unreadAfterSeq: null });
  render({ botId: "bot-1", focused: true, displayedSeq: 11 });
  await flush();
  const readCalls = state.rpc.mock.calls.filter(([name]) => name === "threads/markRead");
  const caps = readCalls.map(([, input]) => (input as { displayedSeq?: number }).displayedSeq);
  expect(caps).toContain(10);
  expect(caps).toContain(11);
});

it("deduplicates the newer frontier after the previous read fails", async () => {
  const first = deferred();
  state.rpc.mockReturnValueOnce(first.promise).mockResolvedValue({ unread: false });
  render({ botId: "a", focused: true, displayedSeq: 4 });
  await flush();
  render({ botId: "a", focused: true, displayedSeq: 5 });
  first.reject(new Error("offline"));
  await flush();
  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(2);
});

it("allows a visible retry when the latest read fails", async () => {
  state.rpc.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ unread: false });
  render({ botId: "a", focused: true, displayedSeq: 4 });
  await flush();
  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(2);
});

it("waits for the snapshot frontier before the first acknowledgement (#8449)", async () => {
  state.rpc.mockResolvedValue({ unreadAfterSeq: 10 });
  // The screen focuses before the cached snapshot has hydrated: an immediate ack must not be
  // sent uncapped, because it would read past the frontier that is about to render.
  render({ botId: "bot-1", focused: true, snapshotReady: false });
  act(() => latest.markReadIfVisible());
  await flush();
  expect(calls("threads/markRead")).toBe(0);

  // Once the cached transcript is committed, the effect acknowledges exactly its frontier.
  render({ botId: "bot-1", focused: true, snapshotReady: true, displayedSeq: 10 });
  await flush();
  expect(state.rpc).toHaveBeenCalledWith("threads/markRead", { botId: "bot-1", displayedSeq: 10 });
});

it("acknowledges without a cap once an empty snapshot is ready", async () => {
  state.rpc.mockResolvedValue({ unreadAfterSeq: null });
  render({ botId: "bot-1", focused: true, snapshotReady: true });
  await flush();
  expect(state.rpc).toHaveBeenCalledWith("threads/markRead", { botId: "bot-1" });
});

it("drops a queued read to latest once a capped transcript replaces the empty snapshot", async () => {
  const swipe = deferred<boolean>();
  const pending = writeInboxSwipe("bot:a", true, () => swipe.promise);
  state.rpc.mockResolvedValue({ unread: true });
  render({ botId: "a", focused: true, snapshotReady: true });
  await flush();
  render({ botId: "a", focused: true, displayedSeq: 5, hasNewerMessages: true });
  swipe.resolve(true);
  await act(async () => {
    await pending;
  });
  expect(state.rpc.mock.calls.map(([, input]) => input.displayedSeq)).toEqual([5]);
});

it("keeps the last rendered read when switching chats with one-second RPC latency", async () => {
  vi.useFakeTimers();
  try {
    const seen = new Map<string, number>();
    state.rpc.mockImplementation(async (_, { botId, displayedSeq }) => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      seen.set(botId, displayedSeq);
      return { unreadAfterSeq: null };
    });
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    render({ botId: "a", focused: true, displayedSeq: 10 });
    await advance(100);
    render({ botId: "a", focused: true, displayedSeq: 11 });
    await advance(100);
    render({ botId: "b", focused: true, displayedSeq: 5 });
    await advance(100);
    expect(seen.size).toBe(0);
    await advance(2000);
    expect(seen.get("b")).toBe(5);
    expect(seen.get("a")).toBe(11);
  } finally {
    vi.useRealTimers();
  }
});

it("clears the inbox immediately and rolls back a partial read before confirming the latest message", async () => {
  const other = { id: "other", unread: true };
  const bots = [{ id: "bot-1", unread: true }, other];
  const read = deferred<{ unreadAfterSeq: number; unread: boolean }>();
  state.rpc.mockReturnValueOnce(read.promise);
  const visible = () => applyUnreadOverrides("bot", bots, overrides);
  render({ botId: "bot-1", focused: true, displayedSeq: 4 });
  await flush();
  expect(visible()[0]?.unread).toBe(false);
  expect(visible()[1]).toBe(other);
  read.resolve({ unreadAfterSeq: 3, unread: true });
  await flush();
  expect(visible()[0]?.unread).toBe(true);

  state.rpc.mockResolvedValueOnce({ unreadAfterSeq: 4, unread: false });
  render({ botId: "bot-1", focused: true, displayedSeq: 5 });
  await flush();
  expect(visible()[0]?.unread).toBe(false);
  expect(visible()[1]).toBe(other);

  state.rpc.mockResolvedValueOnce({ ok: true });
  act(() => latest.markUnreadFrom(message));
  await flush();
  expect(visible()[0]?.unread).toBe(true);
});

it("keeps a group read across overlapping requests and restores its unread dot on failure", async () => {
  const first = deferred<{ unread: boolean }>();
  const second = deferred();
  state.rpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const rows = [{ id: "g", unread: true }];
  const unread = () => applyUnreadOverrides("group", rows, overrides)[0]?.unread;
  render({ groupId: "g", focused: true, snapshotReady: false });
  expect(unread()).toBe(true);
  render({ groupId: "g", focused: true, displayedSeq: 4 });
  expect(unread()).toBe(false);
  render({ groupId: "g", focused: true, displayedSeq: 5 });
  rows[0]!.unread = false; // A stale list refresh missed the newer reply.
  first.resolve({ unread: true });
  await flush();
  expect(unread()).toBe(false);
  second.reject(new Error("offline"));
  await flush();
  expect(unread()).toBe(true);
});

it("leaves the unread dot alone when viewing older messages with newer replies hidden", async () => {
  state.rpc.mockResolvedValue({ unread: true });
  render({ botId: "bot-1", focused: true, displayedSeq: 4, hasNewerMessages: true });
  expect(overrides.size).toBe(0);
  await flush();
});

it("ignores an old inbox snapshot for a confirmed read and accepts a later unread reply", async () => {
  state.rpc.mockResolvedValue({ unread: false });
  render({ botId: "bot-1", focused: true, snapshotReady: false });
  const refresh = (type: "refreshStarted" | "refreshed") => act(() => dispatch({ type }));
  refresh("refreshStarted");
  render({ botId: "bot-1", focused: true, displayedSeq: 5 });
  await flush();
  refresh("refreshed");
  expect(overrides.get("bot:bot-1")).toBe(false);
  refresh("refreshStarted");
  refresh("refreshed");
  expect(overrides.size).toBe(0);
});

it("keeps a manual unread visible while an older automatic read finishes", async () => {
  const automatic = deferred<{ unread: boolean }>();
  const manual = deferred<{ ok: boolean }>();
  state.rpc.mockReturnValueOnce(automatic.promise).mockReturnValueOnce(manual.promise);
  render({ botId: "bot-1", focused: true, displayedSeq: 4 });
  await flush();
  act(() => latest.markUnreadFrom(message));
  expect(overrides.get("bot:bot-1")).toBe(true);
  automatic.resolve({ unread: false });
  await flush();
  expect(overrides.get("bot:bot-1")).toBe(true);
  manual.resolve({ ok: true });
  await flush();
  expect(overrides.get("bot:bot-1")).toBe(true);
});
