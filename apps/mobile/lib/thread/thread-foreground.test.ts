// @vitest-environment ctrl-dom

import type * as CoreModule from "@rakazo/core";
import { reduceThreadSnapshot, signalSpaceAvailabilityChange } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { subscribeThread } from "../api/api-live";
import type { MobileSnapshot } from "../api/mobile-types";
import { hapticSuccess } from "../native/haptics";
import { noteRunCompleted } from "../platform/store-review";
import type { ThreadJumpAnchor } from "./thread-jump";
import { useThreadLiveSubscription } from "./thread-live";
import type { PinnedThreadWindow } from "./thread-window";

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
}));
vi.mock("../api/api-live", () => ({
  subscribeThread: vi.fn(),
}));
vi.mock("@rakazo/core", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreModule>()),
  reduceThreadSnapshot: vi.fn(),
}));
const session = vi.hoisted(() => ({ generation: 1 }));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => session.generation }));
vi.mock("../api/user-error", () => ({ errorText: String }));
// The member status test runs the real reducer; keep its native imports out of jsdom.
vi.mock("../settings/ai-consent", () => ({}));
vi.mock("../notifications/live-notifications", () => ({}));
vi.mock("../native/haptics", () => ({ getHapticsEnabled: () => true, hapticSuccess: vi.fn() }));
vi.mock("../platform/store-review", () => ({ noteRunCompleted: vi.fn() }));

type LiveEvent = { type: string; seq: number; runId?: string };
const ref = <T>(current: T) => ({ current });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Retry and reconnect waits are jittered; pin them to their unjittered values.
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  session.generation = 1;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("thread foreground subscription", () => {
  it("ignores an opening failure after another chat connects", async () => {
    const opening = deferred<MobileSnapshot>();
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, _onEvent, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    });
    const refresh = vi.fn(async () => ({ cursor: 3 }) as MobileSnapshot);
    refresh.mockReturnValueOnce(opening.promise);
    const options = {
      botId: "bot-1",
      foreground: true,
      readOnly: false,
      sessionEpoch: 1,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
      snapRef: ref(null),
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread: vi.fn(),
      refresh,
      commitSnap: vi.fn(),
      setError: vi.fn(),
      refreshMentionBots: vi.fn(async () => {}),
      markReadIfVisible: vi.fn(),
    };
    const root = createRoot(document.createElement("div"));
    let connected = ref(false);
    function Probe({ chatThreadId }: { chatThreadId: string }) {
      connected = useThreadLiveSubscription({ ...options, chatThreadId });
      return null;
    }
    const render = (chatThreadId: string) =>
      act(async () => root.render(createElement(Probe, { chatThreadId })));
    await render("first");
    await render("second");
    await act(async () => opening.reject(new Error("offline")));
    expect(connected.current).toBe(true);
    expect(options.setError).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("loads the person's other chat when the bot switches between shared and private chats", async () => {
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, _onEvent, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    const refresh = vi.fn(async () => ({ threadId: "t", cursor: 3, messages: [] }) as never);
    const options = {
      botId: "bot-1",
      foreground: true,
      readOnly: false,
      sessionEpoch: 1,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
      snapRef: ref(null),
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread: vi.fn(),
      refresh,
      commitSnap: vi.fn(),
      setError: vi.fn(),
      refreshMentionBots: vi.fn(async () => {}),
      markReadIfVisible: vi.fn(),
    };
    const root = createRoot(document.createElement("div"));
    function Probe({ chatThreadId }: { chatThreadId: string }) {
      useThreadLiveSubscription({ ...options, chatThreadId });
      return null;
    }
    await act(async () => root.render(createElement(Probe, { chatThreadId: "shared-chat" })));
    await act(async () => root.render(createElement(Probe, { chatThreadId: "shared-chat" })));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => root.render(createElement(Probe, { chatThreadId: "private-chat" })));
    expect(refresh).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });

  it.each([
    { loaded: "shared", ids: ["shared"], loads: 1 },
    { loaded: "private", ids: ["shared"], loads: 2 },
    { loaded: undefined, ids: ["shared", "private"], loads: 2 },
  ])("loads $loads time(s) when $loaded loaded before the ID was $ids", async (chat) => {
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, _onEvent, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    const snapRef = ref<MobileSnapshot | null>(null);
    const refresh = vi.fn(async () => {
      if (!chat.loaded) return undefined;
      snapRef.current = { botId: "bot-1", threadId: chat.loaded, cursor: 3 } as MobileSnapshot;
      return snapRef.current;
    });
    const options = {
      botId: "bot-1",
      foreground: true,
      readOnly: false,
      sessionEpoch: 1,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
      snapRef,
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread: vi.fn(),
      refresh,
      commitSnap: vi.fn(),
      setError: vi.fn(),
      refreshMentionBots: vi.fn(async () => {}),
      markReadIfVisible: vi.fn(),
    };
    const root = createRoot(document.createElement("div"));
    function Probe({ chatThreadId }: { chatThreadId?: string }) {
      useThreadLiveSubscription({ ...options, chatThreadId });
      return null;
    }
    // Another Space's chat opens before its thread ID is known.
    await act(async () => root.render(createElement(Probe, {})));
    for (const chatThreadId of chat.ids) {
      await act(async () => root.render(createElement(Probe, { chatThreadId })));
      await act(async () => root.render(createElement(Probe, { chatThreadId })));
    }
    expect(refresh).toHaveBeenCalledTimes(chat.loads);
    act(() => root.unmount());
  });

  it("reports disconnection before the aborted stream settles", async () => {
    const stream = deferred<void>();
    vi.mocked(subscribeThread).mockReturnValueOnce(stream.promise);
    const refresh = vi.fn(async () => ({ cursor: 3 }) as MobileSnapshot);
    const options = {
      botId: "bot-1",
      foreground: true,
      readOnly: false,
      sessionEpoch: 1,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
      snapRef: ref(null),
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread: vi.fn(),
      refresh,
      commitSnap: vi.fn(),
      setError: vi.fn(),
      refreshMentionBots: vi.fn(async () => {}),
      markReadIfVisible: vi.fn(),
    };
    const root = createRoot(document.createElement("div"));
    let connected = ref(false);
    function Probe({ chatThreadId }: { chatThreadId: string }) {
      connected = useThreadLiveSubscription({ ...options, chatThreadId });
      return null;
    }
    const render = (chatThreadId: string) =>
      act(async () => root.render(createElement(Probe, { chatThreadId })));
    await render("first");
    expect(connected.current).toBe(true);
    act(() => root.unmount());
    const atCleanup = connected.current;
    await act(async () => stream.resolve());
    expect(atCleanup).toBe(false);
  });

  it.each(["saved", "opening", "stream"])(
    "resumes from a snapshot after a refusal (%s)",
    async (scenario) => {
      vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, _onEvent, signal) => {
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      });
      const paused = Object.assign(new Error("paused"), { status: 403, code: "SPACE_PAUSED" });
      const snapshot = {
        botId: "bot-1",
        threadId: "thread-1",
        cursor: 50,
        messages: [],
        run: null,
      } as unknown as MobileSnapshot;
      const snapRef = ref<MobileSnapshot | null>(scenario === "saved" ? snapshot : null);
      const refresh = vi
        .fn(async () => snapshot)
        .mockRejectedValueOnce(scenario === "opening" ? paused : new Error("offline"));
      if (scenario === "stream") vi.mocked(subscribeThread).mockRejectedValueOnce(paused);
      const context = {
        apiBase: "https://api.example.test",
        headers: { "x-rakazo-space-id": "original" },
      };
      const options = {
        threadContext: async () => context,
        botId: "bot-1",
        foreground: true,
        focused: true,
        readOnly: false,
        sessionEpoch: 1,
        userId: "user-1",
        historyEpoch: ref(0),
        expandedHistoryThread: ref(null),
        pinnedAroundRef: ref(null),
        jumpScrollTarget: ref(null),
        jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
        snapRef,
        terminalRunIds: ref(new Set<string>()),
        readVisibleTarget: ref(null),
        showSavedThread: vi.fn(),
        refresh,
        commitSnap: vi.fn(),
        setError: vi.fn(),
        refreshMentionBots: vi.fn(async () => {}),
        markReadIfVisible: vi.fn(),
      };
      const root = createRoot(document.createElement("div"));
      function Probe() {
        useThreadLiveSubscription(options);
        return null;
      }
      await act(async () => root.render(createElement(Probe, null)));
      expect(subscribeThread).toHaveBeenCalledTimes(scenario === "opening" ? 0 : 1);
      if (scenario !== "saved") {
        expect(refresh).toHaveBeenCalledTimes(1);
        await act(async () => signalSpaceAvailabilityChange());
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(subscribeThread).toHaveBeenCalledTimes(scenario === "opening" ? 1 : 2);
      }
      expect(vi.mocked(subscribeThread).mock.calls.at(-1)![1]).toBe(50);
      expect(vi.mocked(subscribeThread).mock.calls.at(-1)![4]).toBe(context);
      act(() => root.unmount());
    },
  );

  it("does not open a stream when preparation finishes after cleanup", async () => {
    const context = deferred<{ apiBase: string; headers: Record<string, string> }>();
    const refresh = vi.fn(async () => ({ cursor: 3 }) as MobileSnapshot);
    vi.mocked(subscribeThread).mockResolvedValueOnce(undefined);
    const options = {
      botId: "bot-1",
      foreground: true,
      readOnly: false,
      sessionEpoch: 1,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
      snapRef: ref(null),
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread: vi.fn(),
      refresh,
      commitSnap: vi.fn(),
      setError: vi.fn(),
      refreshMentionBots: vi.fn(async () => {}),
      markReadIfVisible: vi.fn(),
    };
    const root = createRoot(document.createElement("div"));
    let connected = ref(false);
    function Probe({ chatThreadId }: { chatThreadId: string }) {
      connected = useThreadLiveSubscription({
        ...options,
        chatThreadId,
        threadContext: () => context.promise,
      });
      return null;
    }
    const render = (chatThreadId: string) =>
      act(async () => root.render(createElement(Probe, { chatThreadId })));
    await render("first");
    act(() => root.unmount());
    await act(async () => context.resolve({ apiBase: "https://example.test", headers: {} }));
    expect(subscribeThread).not.toHaveBeenCalled();
    expect(connected.current).toBe(false);
  });

  it("falls back to -1 for an old saved snapshot that has no cursor (#8448)", async () => {
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, _onEvent, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    // A file written before cursor persistence has no cursor field.
    const snapRef = ref<MobileSnapshot | null>({
      botId: "bot-1",
      threadId: "thread-1",
      messages: [],
      run: null,
    } as unknown as MobileSnapshot);
    const options = {
      botId: "bot-1",
      foreground: true,
      focused: true,
      readOnly: false,
      sessionEpoch: 1,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
      snapRef,
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread: vi.fn(),
      refresh: vi.fn(async () => undefined),
      commitSnap: vi.fn(),
      setError: vi.fn(),
      refreshMentionBots: vi.fn(async () => {}),
      markReadIfVisible: vi.fn(),
    };
    const root = createRoot(document.createElement("div"));
    function Probe() {
      useThreadLiveSubscription(options);
      return null;
    }
    await act(async () => root.render(createElement(Probe, null)));
    await vi.waitFor(() => expect(subscribeThread).toHaveBeenCalledTimes(1));
    expect(vi.mocked(subscribeThread).mock.calls[0]![1]).toBe(-1);
    act(() => root.unmount());
  });

  it("waits for a slow saved-scope load before choosing the resume cursor after a failed fetch (#8448)", async () => {
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, _onEvent, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    // The saved scope (keychain) resolves after the fast-failing head fetch and then commits cursor 50.
    const snapRef = ref<MobileSnapshot | null>(null);
    const savedReady = deferred<void>();
    const showSavedThread = vi.fn(() => {
      void savedReady.promise.then(() => {
        snapRef.current = { cursor: 50 } as MobileSnapshot;
      });
      return savedReady.promise;
    });
    const options = {
      botId: "bot-1",
      foreground: true,
      focused: true,
      readOnly: false,
      sessionEpoch: 1,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
      snapRef,
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread,
      refresh: vi.fn(async () => undefined),
      commitSnap: vi.fn(),
      setError: vi.fn(),
      refreshMentionBots: vi.fn(async () => {}),
      markReadIfVisible: vi.fn(),
    };
    const root = createRoot(document.createElement("div"));
    function Probe() {
      useThreadLiveSubscription(options);
      return null;
    }
    await act(async () => root.render(createElement(Probe, null)));
    // Resolve the slow saved scope only after the effect has started the failed head fetch.
    await act(async () => {
      savedReady.resolve();
      await savedReady.promise;
    });
    await vi.waitFor(() => expect(subscribeThread).toHaveBeenCalledTimes(1));
    expect(vi.mocked(subscribeThread).mock.calls[0]![1]).toBe(50);
    act(() => root.unmount());
  });

  it("retains a trailing snapshot after a burst and skips it if history opens", async () => {
    const snapshot = { cursor: 10 } as MobileSnapshot;
    let deliver: (event: LiveEvent) => void = () => {};
    const pending = deferred<MobileSnapshot>();
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
      deliver = onEvent as unknown as typeof deliver;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    vi.mocked(reduceThreadSnapshot).mockReturnValue(snapshot);
    const refresh = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(snapshot);
    const expandedHistoryThread = ref<string | null>(null);
    const refreshMentionBots = vi.fn(async () => {});
    const root = createRoot(document.createElement("div"));
    function Probe() {
      useThreadLiveSubscription({
        botId: "bot-1",
        foreground: true,
        readOnly: false,
        sessionEpoch: 1,
        userId: "user-1",
        historyEpoch: ref(0),
        expandedHistoryThread,
        pinnedAroundRef: ref(null),
        jumpScrollTarget: ref(null),
        jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
        snapRef: ref(snapshot),
        terminalRunIds: ref(new Set<string>()),
        readVisibleTarget: ref(null),
        showSavedThread: vi.fn(),
        refresh,
        commitSnap: vi.fn(),
        setError: vi.fn(),
        refreshMentionBots,
        markReadIfVisible: vi.fn(),
      });
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    refresh.mockClear();
    deliver({ type: "run.waiting_input", seq: 11 });
    await act(async () => {});
    for (let i = 0; i < 100; i++) deliver({ type: "run.waiting_input", seq: 12 + i });
    await act(async () => {});
    expect(refresh).toHaveBeenCalledTimes(1);
    pending.resolve(snapshot);
    await act(async () => {});
    expect(refresh).toHaveBeenCalledTimes(2);
    // The guard is checked when the queued read starts, not just when it was requested.
    deliver({ type: "run.waiting_input", seq: 112 });
    expandedHistoryThread.current = "thread-1";
    await act(async () => {});
    expect(refresh).toHaveBeenCalledTimes(2);
    expandedHistoryThread.current = null;
    deliver({ type: "run.waiting_input", seq: 113 });
    session.generation += 1;
    await act(async () => {});
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refreshMentionBots).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("keeps group member status right in older history, where no refresh corrects it", async () => {
    const actual = await vi.importActual<typeof CoreModule>("@rakazo/core");
    vi.mocked(reduceThreadSnapshot).mockImplementation(actual.reduceThreadSnapshot);
    vi.mocked(rpc).mockResolvedValue({ cursor: 10, threadId: "thread-1" } as never);
    let deliver: (event: LiveEvent & { botId?: string; createdAt?: string }) => void = () => {};
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
      deliver = onEvent as unknown as typeof deliver;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    const snapRef = ref<MobileSnapshot | null>({
      groupId: "group-1",
      threadId: "thread-1",
      cursor: 10,
      messages: [],
      olderCursor: 1,
      run: null,
      activeRuns: [],
      members: [{ botId: "bot-1", name: "Writer", color: "blue", status: "idle" }],
    } as unknown as MobileSnapshot);
    const commitSnap = vi.fn((next: MobileSnapshot | null) => {
      snapRef.current = next;
    });
    const refresh = vi.fn(async () => snapRef.current ?? undefined);
    const root = createRoot(document.createElement("div"));
    function Probe() {
      useThreadLiveSubscription({
        groupId: "group-1",
        foreground: true,
        focused: true,
        readOnly: false,
        sessionEpoch: 1,
        userId: "user-1",
        historyEpoch: ref(0),
        expandedHistoryThread: ref<string | null>("thread-1"),
        pinnedAroundRef: ref(null),
        jumpScrollTarget: ref(null),
        jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
        snapRef,
        terminalRunIds: ref(new Set<string>()),
        readVisibleTarget: ref(null),
        showSavedThread: vi.fn(),
        refresh,
        commitSnap,
        setError: vi.fn(),
        refreshMentionBots: vi.fn(async () => {}),
        markReadIfVisible: vi.fn(),
      });
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    refresh.mockClear();
    const status = () => snapRef.current?.members?.[0]?.status;

    deliver({ type: "run.started", seq: 11, botId: "bot-1", runId: "run-1" });
    expect(status()).toBe("running");
    deliver({ type: "run.waiting_input", seq: 12, botId: "bot-1", runId: "run-1" });
    await act(async () => {});
    expect(status()).toBe("waiting_input");
    deliver({ type: "run.started", seq: 13, botId: "bot-1", runId: "run-1" });
    deliver({
      type: "run.completed",
      seq: 14,
      botId: "bot-1",
      runId: "run-1",
      createdAt: new Date().toISOString(),
    });
    await act(async () => {});
    expect(status()).toBe("idle");
    expect(snapRef.current?.run).toBeNull();
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("confirms live completions once and suppresses failures, hidden chats and catch-up events", async () => {
    const actual = await vi.importActual<typeof CoreModule>("@rakazo/core");
    vi.mocked(reduceThreadSnapshot).mockImplementation(actual.reduceThreadSnapshot);
    type Event = Parameters<Parameters<typeof subscribeThread>[2]>[0];
    let deliver: (event: Event) => void = () => {};
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
      deliver = onEvent;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    const snapRef = ref<MobileSnapshot | null>({
      botId: "bot-1",
      threadId: "thread-1",
      cursor: 10,
      messages: [],
      run: null,
      activeRuns: [],
    } as unknown as MobileSnapshot);
    const refresh = vi.fn(async () => snapRef.current ?? undefined);
    let headCursor = 10;
    let pendingHead: Promise<{ cursor: number; threadId: string }> | undefined;
    vi.mocked(rpc).mockImplementation(
      async () => (pendingHead ?? { cursor: headCursor, threadId: "thread-1" }) as never,
    );
    const refreshMentionBots = vi.fn(async () => {});
    const markReadIfVisible = vi.fn();
    const root = createRoot(document.createElement("div"));
    function Probe({ focused, foreground }: { focused: boolean; foreground: boolean }) {
      useThreadLiveSubscription({
        botId: "bot-1",
        focused,
        foreground,
        readOnly: false,
        sessionEpoch: 1,
        userId: "user-1",
        historyEpoch: ref(0),
        expandedHistoryThread: ref("thread-1"),
        pinnedAroundRef: ref(null),
        jumpScrollTarget: ref(null),
        jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
        snapRef,
        terminalRunIds: ref(new Set<string>()),
        readVisibleTarget: ref(null),
        showSavedThread: vi.fn(),
        refresh,
        commitSnap: (next) => {
          snapRef.current = next;
        },
        setError: vi.fn(),
        refreshMentionBots,
        markReadIfVisible,
      });
      return null;
    }
    const render = (focused: boolean, foreground = true) =>
      act(async () => root.render(createElement(Probe, { focused, foreground })));
    await render(true);
    refresh.mockClear();
    const event = (type: string, seq: number, runId: string): Event => ({
      type,
      seq,
      runId,
      botId: "bot-1",
      // Device and server clocks can disagree in either direction.
      createdAt: seq % 2 ? "1970-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
    });
    deliver(event("run.started", 11, "run-1"));
    deliver(event("thread.progress", 12, "run-1"));
    expect(hapticSuccess).not.toHaveBeenCalled();
    deliver(event("run.completed", 13, "run-1"));
    expect(snapRef.current?.run).toBeNull();
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
    deliver(event("run.completed", 13, "run-1"));
    deliver(event("run.completed", 14, "run-1"));
    deliver(event("run.failed", 15, "run-2"));
    deliver(event("run.cancelled", 16, "run-3"));
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
    expect(noteRunCompleted).toHaveBeenCalledTimes(1);
    await render(false);
    expect(subscribeThread).toHaveBeenCalledTimes(1);
    deliver(event("run.completed", 18, "hidden-run"));
    const finishHead = deferred<{ cursor: number; threadId: string }>();
    pendingHead = finishHead.promise;
    await render(true);
    expect(subscribeThread).toHaveBeenCalledTimes(1);
    deliver(event("run.completed", 19, "pending-head-run"));
    deliver(event("run.completed", 19, "pending-head-run"));
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
    await act(async () => finishHead.resolve({ cursor: 18, threadId: "thread-1" }));
    pendingHead = undefined;
    expect(hapticSuccess).toHaveBeenCalledTimes(2);
    deliver(event("run.completed", 20, "pending-head-run"));
    expect(hapticSuccess).toHaveBeenCalledTimes(2);
    expect(noteRunCompleted).toHaveBeenCalledTimes(2);
    headCursor = 21;
    await render(true, false);
    deliver(event("run.completed", 21, "aborted-stream"));
    await render(true);
    deliver(event("run.completed", 21, "background-run"));
    expect(hapticSuccess).toHaveBeenCalledTimes(2);
    deliver(event("run.started", 22, "run-4"));
    deliver(event("run.completed", 23, "run-4"));
    expect(hapticSuccess).toHaveBeenCalledTimes(3);
    expect(noteRunCompleted).toHaveBeenCalledTimes(4);
    await act(async () => {});
    expect(refresh).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it.each([false, true])(
    "replays feedback without rewinding a newer snapshot (head retry %s)",
    async (retryHead) => {
      if (retryHead) vi.useFakeTimers();
      const actual = await vi.importActual<typeof CoreModule>("@rakazo/core");
      vi.mocked(reduceThreadSnapshot).mockImplementation(actual.reduceThreadSnapshot);
      type Event = Parameters<Parameters<typeof subscribeThread>[2]>[0];
      let deliver: (event: Event) => void = () => {};
      const cursors: number[] = [];
      vi.mocked(subscribeThread).mockImplementation(async (_target, cursor, onEvent, signal) => {
        cursors.push(cursor);
        deliver = onEvent;
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      });
      const head = deferred<{ cursor: number; threadId: string }>();
      vi.mocked(rpc).mockImplementation(async () => head.promise as never);
      if (retryHead) {
        vi.mocked(rpc).mockRejectedValueOnce(
          Object.assign(new Error("Unavailable"), { status: 503 }),
        );
      }
      const initial = deferred<MobileSnapshot>();
      const snapshot = {
        botId: "bot-1",
        threadId: "thread-1",
        cursor: 15,
        olderCursor: null,
        messages: [{ id: "newer-message", role: "bot", blocks: [{ kind: "text", text: "Done" }] }],
        run: null,
        activeRuns: [],
      } as MobileSnapshot;
      const snapRef = ref<MobileSnapshot | null>(snapshot);
      const commitSnap = vi.fn((next: MobileSnapshot | null) => {
        snapRef.current = next;
      });
      const refresh = vi.fn(() => initial.promise);
      const refreshMentionBots = vi.fn(async () => {});
      const markReadIfVisible = vi.fn();
      const root = createRoot(document.createElement("div"));
      function Probe({ foreground }: { foreground: boolean }) {
        useThreadLiveSubscription({
          botId: "bot-1",
          focused: true,
          foreground,
          readOnly: false,
          sessionEpoch: 1,
          userId: "user-1",
          historyEpoch: ref(0),
          expandedHistoryThread: ref("thread-1"),
          pinnedAroundRef: ref(null),
          jumpScrollTarget: ref(null),
          jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
          snapRef,
          terminalRunIds: ref(new Set<string>()),
          readVisibleTarget: ref(null),
          showSavedThread: vi.fn(),
          refresh,
          commitSnap,
          setError: vi.fn(),
          refreshMentionBots,
          markReadIfVisible,
        });
        return null;
      }
      try {
        await act(async () => root.render(createElement(Probe, { foreground: true })));
        if (retryHead) await act(async () => vi.advanceTimersByTimeAsync(250));
        await act(async () => head.resolve({ cursor: 10, threadId: "thread-1" }));
        expect(subscribeThread).not.toHaveBeenCalled();
        await act(async () => initial.resolve(snapshot));
        expect(cursors).toEqual([10]);
        const event = (type: string, seq: number, runId: string): Event => ({
          type,
          seq,
          runId,
          botId: "bot-1",
          createdAt: "1970-01-01T00:00:00Z",
        });
        deliver(event("run.completed", 9, "historical-run"));
        deliver(event("run.started", 11, "covered-run"));
        deliver(event("run.completed", 12, "covered-run"));
        expect(snapRef.current).toBe(snapshot);
        await act(async () => root.render(createElement(Probe, { foreground: false })));
        vi.mocked(rpc).mockResolvedValue({ cursor: 15, threadId: "thread-1" } as never);
        await act(async () => root.render(createElement(Probe, { foreground: true })));
        expect(cursors).toEqual([10, 12]);
        deliver(event("thread.cleared", 13, "covered-run"));
        deliver(event("run.completed", 14, "covered-run"));
        deliver(event("run.started", 15, "covered-run"));
        expect(hapticSuccess).toHaveBeenCalledTimes(1);
        expect(reduceThreadSnapshot).not.toHaveBeenCalled();
        expect(commitSnap).not.toHaveBeenCalled();
        expect(snapRef.current).toBe(snapshot);
        deliver(event("run.started", 16, "live-run"));
        deliver(event("run.completed", 17, "live-run"));
        expect(hapticSuccess).toHaveBeenCalledTimes(2);
        expect(snapRef.current?.cursor).toBe(17);
        expect(snapRef.current?.run).toBeNull();
        expect(snapRef.current?.messages).toEqual(snapshot.messages);
        expect(commitSnap).toHaveBeenCalledTimes(2);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it("marks snapshot-covered bot messages read without projecting replay over the snapshot", async () => {
    type Event = Parameters<Parameters<typeof subscribeThread>[2]>[0];
    let deliver!: (event: Event) => void;
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
      deliver = onEvent;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    vi.mocked(rpc).mockResolvedValue({ cursor: 10, threadId: "thread-1" } as never);
    const snapshot = { cursor: 17 } as MobileSnapshot;
    const snapRef = ref<MobileSnapshot | null>(snapshot);
    const readVisibleTarget = ref<string | null>("bot-1");
    const markReadIfVisible = vi.fn();
    const refreshMentionBots = vi.fn(async () => {});
    const refresh = vi.fn(async () => snapshot);
    const commitSnap = vi.fn();
    const root = createRoot(document.createElement("div"));
    function Probe() {
      useThreadLiveSubscription({
        botId: "bot-1",
        focused: true,
        foreground: true,
        readOnly: false,
        sessionEpoch: 1,
        userId: "user-1",
        historyEpoch: ref(0),
        expandedHistoryThread: ref(null),
        pinnedAroundRef: ref(null),
        jumpScrollTarget: ref(null),
        jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
        snapRef,
        terminalRunIds: ref(new Set<string>()),
        readVisibleTarget,
        showSavedThread: vi.fn(),
        refresh,
        commitSnap,
        setError: vi.fn(),
        refreshMentionBots,
        markReadIfVisible,
      });
      return null;
    }
    try {
      await act(async () => root.render(createElement(Probe)));
      expect(subscribeThread).toHaveBeenCalledWith(
        { botId: "bot-1" },
        10,
        expect.anything(),
        expect.anything(),
        undefined,
      );
      deliver({
        type: "thread.message.created",
        seq: 13,
        botId: "bot-1",
        createdAt: "1970-01-01T00:00:00Z",
        payload: { role: "bot" },
      });
      expect(markReadIfVisible).toHaveBeenCalledOnce();
      expect(readVisibleTarget.current).toBeNull();
      // In a shared space another member's message is new here too; the viewer's own is not.
      const sentBy = (id: string, seq: number) =>
        deliver({
          type: "thread.message.created",
          seq,
          botId: "bot-1",
          createdAt: "1970-01-01T00:00:00Z",
          payload: { role: "user", author: { id, name: id } },
        });
      sentBy("user-1", 14);
      expect(markReadIfVisible).toHaveBeenCalledOnce();
      sentBy("user-2", 15);
      expect(markReadIfVisible).toHaveBeenCalledTimes(2);
      deliver({ type: "bot.updated", seq: 16, botId: "bot-1", createdAt: "1970-01-01T00:00:00Z" });
      expect(refreshMentionBots).toHaveBeenCalledOnce();
      expect(reduceThreadSnapshot).not.toHaveBeenCalled();
      expect(commitSnap).not.toHaveBeenCalled();
      expect(snapRef.current).toBe(snapshot);
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([{ status: 503 }, { status: 403 }, { status: 403, code: "SPACE_PAUSED" }])(
    "bounds a slow feedback lookup and handles $status $code without holding up chat",
    async (failure) => {
      vi.useFakeTimers();
      const actual = await vi.importActual<typeof CoreModule>("@rakazo/core");
      vi.mocked(reduceThreadSnapshot).mockImplementation(actual.reduceThreadSnapshot);
      type Event = Parameters<Parameters<typeof subscribeThread>[2]>[0];
      let deliver: (event: Event) => void = () => {};
      vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
        deliver = onEvent;
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      });
      const first = deferred<never>();
      const retry = deferred<{ cursor: number; threadId: string }>();
      // The first request deliberately ignores cancellation so the bootstrap bound is independent.
      vi.mocked(rpc)
        .mockImplementationOnce(async () => first.promise)
        .mockImplementation(async () => retry.promise as never);
      const snapRef = ref<MobileSnapshot | null>({
        botId: "bot-1",
        threadId: "thread-1",
        cursor: 10,
        olderCursor: null,
        messages: [],
        run: null,
        activeRuns: [],
      } as MobileSnapshot);
      const refresh = vi.fn(async () => snapRef.current ?? undefined);
      const root = createRoot(document.createElement("div"));
      function Probe() {
        useThreadLiveSubscription({
          botId: "bot-1",
          focused: true,
          foreground: true,
          readOnly: false,
          sessionEpoch: 1,
          userId: "user-1",
          historyEpoch: ref(0),
          expandedHistoryThread: ref("thread-1"),
          pinnedAroundRef: ref(null),
          jumpScrollTarget: ref(null),
          jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
          snapRef,
          terminalRunIds: ref(new Set<string>()),
          readVisibleTarget: ref(null),
          showSavedThread: vi.fn(),
          refresh,
          commitSnap: (next) => {
            snapRef.current = next;
          },
          setError: vi.fn(),
          refreshMentionBots: vi.fn(async () => {}),
          markReadIfVisible: vi.fn(),
        });
        return null;
      }
      const complete = (seq: number, runId: string): Event => ({
        type: "run.completed",
        seq,
        runId,
      });
      try {
        await act(async () => root.render(createElement(Probe)));
        expect(subscribeThread).not.toHaveBeenCalled();
        await act(async () => vi.advanceTimersByTimeAsync(249));
        expect(subscribeThread).not.toHaveBeenCalled();
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(subscribeThread).toHaveBeenCalledExactlyOnceWith(
          { botId: "bot-1" },
          10,
          expect.any(Function),
          expect.any(AbortSignal),
          undefined,
        );
        deliver(complete(11, "failed-window"));
        expect(snapRef.current?.cursor).toBe(11);
        expect(hapticSuccess).not.toHaveBeenCalled();
        await act(async () => first.reject(Object.assign(new Error("Unavailable"), failure)));
        if (failure.status === 403 && !failure.code) {
          await act(async () => vi.advanceTimersByTimeAsync(10_000));
          expect(rpc).toHaveBeenCalledTimes(1);
          deliver(complete(12, "after-refusal"));
          expect(hapticSuccess).not.toHaveBeenCalled();
          return;
        }
        await act(async () => vi.advanceTimersByTimeAsync(failure.code ? 10_000 : 249));
        expect(rpc).toHaveBeenCalledTimes(1);
        if (failure.code) await act(async () => signalSpaceAvailabilityChange());
        else await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(rpc).toHaveBeenCalledTimes(2);
        deliver(complete(12, "retry-catch-up"));
        await act(async () => retry.resolve({ cursor: 12, threadId: "thread-1" }));
        expect(hapticSuccess).not.toHaveBeenCalled();
        deliver(complete(12, "retry-catch-up"));
        deliver(complete(13, "live-after-retry"));
        expect(hapticSuccess).toHaveBeenCalledTimes(1);
        deliver(complete(14, "live-after-retry"));
        expect(hapticSuccess).toHaveBeenCalledTimes(1);
        expect(subscribeThread).toHaveBeenCalledTimes(1);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it("recovers feedback on a 500 ms connection without delaying live chat or refocusing", async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof CoreModule>("@rakazo/core");
    vi.mocked(reduceThreadSnapshot).mockImplementation(actual.reduceThreadSnapshot);
    type Event = Parameters<Parameters<typeof subscribeThread>[2]>[0];
    let deliver: (event: Event) => void = () => {};
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
      deliver = onEvent;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    let headCursor = 10;
    vi.mocked(rpc).mockImplementation(
      (_procedure, _input, options) =>
        new Promise((resolve, reject) => {
          const capturedCursor = headCursor;
          const cancel = () => {
            clearTimeout(timer);
            reject(options?.signal?.reason);
          };
          const timer = setTimeout(() => {
            options?.signal?.removeEventListener("abort", cancel);
            resolve({ cursor: capturedCursor, threadId: "thread-1" });
          }, 500);
          options?.signal?.addEventListener("abort", cancel, { once: true });
        }) as never,
    );
    const snapRef = ref<MobileSnapshot | null>({
      botId: "bot-1",
      threadId: "thread-1",
      cursor: 10,
      olderCursor: null,
      messages: [],
      run: null,
      activeRuns: [],
    } as MobileSnapshot);
    const refresh = vi.fn(async () => snapRef.current ?? undefined);
    const refreshMentionBots = vi.fn(async () => {});
    const markReadIfVisible = vi.fn();
    const root = createRoot(document.createElement("div"));
    function Probe() {
      useThreadLiveSubscription({
        botId: "bot-1",
        focused: true,
        foreground: true,
        readOnly: false,
        sessionEpoch: 1,
        userId: "user-1",
        historyEpoch: ref(0),
        expandedHistoryThread: ref("thread-1"),
        pinnedAroundRef: ref(null),
        jumpScrollTarget: ref(null),
        jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
        snapRef,
        terminalRunIds: ref(new Set<string>()),
        readVisibleTarget: ref(null),
        showSavedThread: vi.fn(),
        refresh,
        commitSnap: (next) => {
          snapRef.current = next;
        },
        setError: vi.fn(),
        refreshMentionBots,
        markReadIfVisible,
      });
      return null;
    }
    const complete = (seq: number, runId: string): Event => ({ type: "run.completed", seq, runId });
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(subscribeThread).toHaveBeenCalledTimes(1);
      headCursor = 11;
      deliver(complete(11, "before-retry"));
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(rpc).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(250));
      deliver(complete(12, "during-retry"));
      expect(hapticSuccess).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(hapticSuccess).toHaveBeenCalledTimes(1);
      deliver(complete(12, "during-retry"));
      deliver(complete(13, "during-retry"));
      expect(hapticSuccess).toHaveBeenCalledTimes(1);
      deliver(complete(14, "after-retry"));
      expect(hapticSuccess).toHaveBeenCalledTimes(2);
      expect(subscribeThread).toHaveBeenCalledTimes(1);
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(snapRef.current?.cursor).toBe(14);
    } finally {
      act(() => root.unmount());
    }
  });

  it.each(["latest", "expanded", "search"])(
    "replays missed updates and clears in the %s window, but starts fresh for another chat",
    async (mode) => {
      const applied: number[] = [];
      const cursors: number[] = [];
      let deliver: (event: LiveEvent) => void = () => {};
      const snapshot = { cursor: 10 } as MobileSnapshot;
      vi.mocked(rpc).mockImplementation(async () => snapshot as never);
      vi.mocked(subscribeThread).mockImplementation(async (_target, cursor, onEvent, signal) => {
        cursors.push(cursor);
        deliver = onEvent as unknown as typeof deliver;
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      });
      vi.mocked(reduceThreadSnapshot).mockImplementation((_snapshot, event) => {
        applied.push(event.seq ?? -1);
        return snapshot;
      });
      const refresh = vi.fn(async () => snapshot);
      const refreshMentionBots = vi.fn(async () => undefined);
      const markReadIfVisible = vi.fn();
      const refs = {
        historyEpoch: ref(0),
        expandedHistoryThread: ref<string | null>(mode === "latest" ? null : "thread-1"),
        pinnedAroundRef: ref<PinnedThreadWindow | null>(
          mode === "search"
            ? { messageId: "message-1", threadId: "thread-1", newerCursor: 5 }
            : null,
        ),
        jumpScrollTarget: ref<string | null>(mode === "search" ? "message-1" : null),
        jumpAnchor: ref({ release: vi.fn() } as unknown as ThreadJumpAnchor),
        snapRef: ref<MobileSnapshot | null>(snapshot),
        terminalRunIds: ref(new Set<string>()),
        readVisibleTarget: ref<string | null>(null),
      };
      function Probe({ botId, foreground }: { botId: string; foreground: boolean }) {
        useThreadLiveSubscription({
          botId,
          foreground,
          readOnly: false,
          sessionEpoch: 1,
          userId: "user-1",
          messageId: mode === "search" ? "message-1" : undefined,
          ...refs,
          showSavedThread: vi.fn(),
          refresh,
          commitSnap: vi.fn(),
          setError: vi.fn(),
          refreshMentionBots,
          markReadIfVisible,
        });
        return null;
      }
      const root = createRoot(document.createElement("div"));
      const render = (botId: string, foreground: boolean) =>
        act(async () => root.render(createElement(Probe, { botId, foreground })));

      await render("bot-1", true);
      deliver({ type: "thread.message.updated", seq: 11 });
      refresh.mockClear();
      // Another device paused a run; the event has no owner to expose Dismiss.
      deliver({ type: "run.waiting_input", seq: 12, runId: "run-other-device" });
      await act(async () => {});
      expect(applied).toEqual([11, 12]);
      expect(refresh).toHaveBeenCalledTimes(mode === "latest" ? 1 : 0);
      expect(refreshMentionBots).not.toHaveBeenCalled();
      await render("bot-1", false);
      // A late callback from the aborted stream must not advance the saved cursor.
      deliver({ type: "thread.message.updated", seq: 13 });
      snapshot.cursor = 20;
      await render("bot-1", true);
      expect(cursors).toEqual([10, 12]);
      deliver({ type: "thread.message.updated", seq: 13 });
      deliver({ type: "thread.cleared", seq: 14 });
      expect(applied).toEqual([11, 12, 13, 14]);
      expect(refs.expandedHistoryThread.current).toBeNull();
      expect(refs.pinnedAroundRef.current).toBeNull();
      expect(refs.jumpScrollTarget.current).toBeNull();
      await render("bot-2", true);
      expect(cursors).toEqual([10, 12, 20]);
      act(() => root.unmount());
    },
  );
});
