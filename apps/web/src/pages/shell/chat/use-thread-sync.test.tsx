// @vitest-environment ctrl-dom

import type { ComputerStatus, ProductEvent, ThreadSnapshot } from "@rakazo/contracts";
import { runThreadSubscription } from "@rakazo/core";
import { fetchFresh } from "@rakazo/core/query";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "../../../lib/query/query";
import { useComputerControls, useComputerState } from "../computers/use-computer";
import { useThreadSync } from "./use-thread-sync";

vi.mock("@rakazo/core", async (original) => ({
  ...(await original<typeof import("@rakazo/core")>()),
  runThreadSubscription: vi.fn(async () => {}),
}));
vi.mock("@rakazo/core/query", () => ({ fetchFresh: vi.fn(async () => []) }));

const ref = <T,>(current: T) => ({ current });
const flush = () => act(async () => {});

function syncInput({
  inGroup,
  get,
  refreshBots = vi.fn(async () => {}),
  commitSnapshot,
  bot = { status: "idle", threadStatus: "idle" },
  groupMuted = false,
  notifyBrowserForEvent = vi.fn(),
}: {
  inGroup: boolean;
  groupMuted?: boolean;
  notifyBrowserForEvent?: () => void;
  get: (input: unknown, options?: { signal?: AbortSignal }) => Promise<ThreadSnapshot>;
  refreshBots?: () => Promise<void>;
  commitSnapshot: (next: ThreadSnapshot | null) => void;
  bot?: { status: string; threadStatus?: string };
}) {
  return {
    rpc: { threads: { get } },
    queries: {
      threads: { get: { queryKey: vi.fn(() => ["thread"]) } },
      routines: { list: { queryOptions: vi.fn() }, history: { key: vi.fn(() => ["history"]) } },
      skills: { list: { queryOptions: vi.fn() } },
    },
    thread: {
      snapshot: null,
      snapshotRef: ref(null),
      commitSnapshot,
      updateSnapshot: vi.fn(),
      setRoutines: vi.fn(),
      setRoutinesBotId: vi.fn(),
      setTaughtSkills: vi.fn(),
      setTaughtSkillsBotId: vi.fn(),
      bootstrappedThread: ref(null),
      expandedHistoryThread: ref(null),
      historyEpoch: ref(0),
      messageScroll: ref(null),
      pinnedAroundRef: ref(null),
      resetHistory: vi.fn(),
    },
    computerState: {
      computerRef: ref(null),
      commitComputer: vi.fn(),
      cacheComputerFor: vi.fn(),
      showCachedComputer: vi.fn(),
      computerOpenRef: ref(false),
      computerBotIdRef: ref(null),
      refreshComputerScreen: vi.fn(async () => {}),
      isOwnControlEvent: vi.fn(() => false),
      isOwnAnswer: vi.fn(() => false),
    },
    active: inGroup ? undefined : { id: "bot-1", name: "Bot", ...bot },
    activeGroup: inGroup ? { id: "group-1", name: "Group", muted: groupMuted } : undefined,
    inGroup,
    groupId: inGroup ? "group-1" : undefined,
    activeBotId: ref(inGroup ? undefined : "bot-1"),
    activeGroupId: ref(inGroup ? "group-1" : undefined),
    botsRef: ref([]),
    searchParamsRef: ref(new URLSearchParams()),
    refreshBots,
    notifyBrowserForEvent,
  } as unknown as Parameters<typeof useThreadSync>[0];
}

afterEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(["suspended", null] as const)(
  "updates an open computer preview from %s when a run wakes it",
  async (initialState) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const running: ComputerStatus = {
      botId: "bot-1",
      mode: "dedicated",
      kind: "docker",
      state: "running",
      controlHolder: "none",
      controlBotId: null,
      takeoverRequested: false,
      screenAvailable: true,
      screenWidth: 1280,
      screenHeight: 800,
      homeRevision: null,
      busyBotName: null,
      canUpdate: false,
      terminalAvailable: false,
    };
    const snapshot: ThreadSnapshot = {
      threadId: "thread-1",
      cursor: 1,
      olderCursor: null,
      messages: [],
      run: null,
    };
    const get = vi.fn(async () => ({ ...snapshot, cursor: 2, computer: running }));
    const input = syncInput({ inGroup: false, get, commitSnapshot: vi.fn() });
    const screenUrl = vi.fn(async () => ({ url: "https://screen.test/preview" }));
    const rpc = { threads: { get }, computer: { screenUrl } };
    let state!: ReturnType<typeof useComputerState>;
    function Probe() {
      state = useComputerState({
        rpc: rpc as never,
        panel: "settings",
        activeId: "bot-1",
        activeBotId: input.activeBotId,
      });
      useThreadSync({ ...input, rpc: rpc as never, computerState: state });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe)));
      if (initialState) {
        await act(async () =>
          state.commitComputer({ ...running, state: initialState, screenAvailable: false }),
        );
      }
      expect(state.computer?.state ?? null).toBe(initialState);
      expect(screenUrl).not.toHaveBeenCalled();
      const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
      const event: ProductEvent = {
        id: "event-2",
        spaceId: "space-1",
        threadId: snapshot.threadId,
        seq: 2,
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "computer.status",
        botId: "bot-1",
        payload: { status: "running" },
      };
      await act(async () => {
        subscription.applyEvent(event);
        subscription.onEvent(event, snapshot);
      });
      expect(state.computer?.state).toBe("running");
      expect(state.screenUrl).toBe("https://screen.test/preview");
      expect(screenUrl).toHaveBeenCalledExactlyOnceWith({ botId: "bot-1", preview: true });
      expect(get).toHaveBeenCalledTimes(initialState ? 0 : 1);
      input.thread.snapshotRef.current = {
        ...snapshot,
        botId: "bot-1",
        computer: { ...running, state: "suspended" },
      };
    } finally {
      act(() => root.unmount());
    }
    expect(queryClient.getQueryData(["thread"])).toMatchObject({ computer: { state: "running" } });
  },
);

it.each([false, true])(
  "coalesces real %s group event callbacks and drops queued work on leave",
  async (inGroup) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const snapshot = {
      threadId: "thread-1",
      cursor: 1,
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot;
    const reads = [deferred<ThreadSnapshot>(), deferred<ThreadSnapshot>()];
    const get = vi.fn(() => reads[get.mock.calls.length - 1]!.promise);
    const roster = deferred<void>();
    const refreshBots = vi.fn(() => roster.promise);
    const commitSnapshot = vi.fn();
    const input = syncInput({ inGroup, get, refreshBots, commitSnapshot });
    function Probe() {
      useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
    const event = { type: "run.completed", payload: {}, runId: "run-1" } as ProductEvent;
    const deliver = () => subscription.onEvent(event, snapshot);
    deliver();
    await flush();
    for (let i = 0; i < 100; i++) deliver();
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    expect(refreshBots).toHaveBeenCalledTimes(1);
    reads[0]!.resolve(snapshot);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(commitSnapshot).toHaveBeenCalledWith(snapshot);
    // A pending trailing read from the burst must not run after teardown.
    act(() => root.unmount());
    reads[1]!.resolve(snapshot);
    roster.resolve();
    await flush();
    expect(refreshBots).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(subscription.signal.aborted).toBe(true);
  },
);

it("keeps a muted group's news out of browser alerts, and follows an unmute", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const snapshot = {
    threadId: "thread-1",
    cursor: 1,
    messages: [],
    run: null,
  } as unknown as ThreadSnapshot;
  const get = vi.fn(() => new Promise<ThreadSnapshot>(() => undefined));
  const notify = vi.fn();
  const muted = syncInput({
    inGroup: true,
    groupMuted: true,
    get,
    commitSnapshot: vi.fn(),
    notifyBrowserForEvent: notify,
  });
  function Probe({ input }: { input: ReturnType<typeof syncInput> }) {
    useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe, { input: muted })));
  const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
  subscription.onEvent({ type: "run.completed", payload: {} } as ProductEvent, snapshot);
  expect(muted.notifyBrowserForEvent).toHaveBeenCalledWith(
    expect.anything(),
    "thread-1",
    1,
    true,
    "Group",
    false,
    "group-1",
  );

  // The same subscription follows a later unmute, since its effect does not rebuild.
  const unmuted = syncInput({
    inGroup: true,
    groupMuted: false,
    get,
    commitSnapshot: vi.fn(),
    notifyBrowserForEvent: notify,
  });
  await act(async () => root.render(createElement(Probe, { input: unmuted })));
  subscription.onEvent({ type: "run.completed", payload: {} } as ProductEvent, snapshot);
  expect(unmuted.notifyBrowserForEvent).toHaveBeenLastCalledWith(
    expect.anything(),
    "thread-1",
    1,
    true,
    "Group",
    true,
    "group-1",
  );
  act(() => root.unmount());
});

it.each([
  { type: "thread.meta", payload: { retryQueued: true } },
  { type: "thread.message.created", payload: { messageId: "post", role: "bot" } },
] as const)(
  "reads the group snapshot for $type without a saved message sequence",
  async ({ type, payload }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const snapshot = {
      threadId: "thread-1",
      groupId: "group-1",
      cursor: 1,
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot;
    const refreshed = { ...snapshot, cursor: 2 };
    const get = vi.fn(async () => refreshed);
    const commitSnapshot = vi.fn();
    const input = syncInput({ inGroup: true, get, commitSnapshot });
    function Probe() {
      useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
    await act(async () => {
      subscription.onEvent(
        {
          id: "event-2",
          type,
          threadId: snapshot.threadId,
          spaceId: "space-1",
          botId: "bot-1",
          seq: 2,
          createdAt: "2026-01-01T00:00:00.000Z",
          payload,
        },
        snapshot,
      );
    });
    expect(commitSnapshot).toHaveBeenCalledWith(refreshed);
    act(() => root.unmount());
  },
);

it.each([false, true])(
  "refreshes a group computer unless this tab initiated it: %s",
  async (own) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const snapshot = {
      threadId: "thread-1",
      cursor: 1,
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot;
    const get = vi.fn(() => Promise.resolve(snapshot));
    const commitSnapshot = vi.fn();
    const input = syncInput({ inGroup: true, get, commitSnapshot });
    input.computerState.computerBotIdRef.current = "bot-computer";
    vi.mocked(input.computerState.isOwnControlEvent).mockReturnValue(own);
    vi.mocked(input.computerState.isOwnAnswer).mockReturnValue(own);
    function Probe() {
      useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
    const released = (botId: string) =>
      ({
        type: "computer.takeover.released",
        botId,
        payload: { holder: "none" },
      }) as unknown as ProductEvent;
    subscription.onEvent(released("bot-computer"), snapshot);
    await flush();
    expect(input.computerState.refreshComputerScreen).toHaveBeenCalledTimes(own ? 0 : 1);
    if (!own)
      expect(input.computerState.refreshComputerScreen).toHaveBeenCalledWith("bot-computer");
    subscription.onEvent(
      {
        ...released("bot-computer"),
        payload: { answered: true, leaseId: null },
      } as unknown as ProductEvent,
      snapshot,
    );
    subscription.onEvent(released("bot-other"), snapshot);
    await flush();
    expect(input.computerState.refreshComputerScreen).toHaveBeenCalledTimes(own ? 0 : 2);
    act(() => root.unmount());
  },
);

it.each([
  [true, 0],
  [false, 1],
])(
  "reads the screen for a control event unless this tab asked for it (own: %s)",
  async (own, reads) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const snapshot = {
      threadId: "thread-1",
      cursor: 1,
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot;
    const input = syncInput({
      inGroup: false,
      get: vi.fn(async () => snapshot),
      commitSnapshot: vi.fn(),
    });
    vi.mocked(input.computerState.isOwnControlEvent).mockReturnValue(own);
    vi.mocked(input.computerState.isOwnAnswer).mockReturnValue(own);
    function Probe() {
      useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    vi.mocked(input.computerState.refreshComputerScreen).mockClear();
    const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
    subscription.onEvent(
      {
        type: "computer.takeover.granted",
        payload: { leaseId: "lease-1" },
      } as unknown as ProductEvent,
      snapshot,
    );
    await flush();
    expect(input.computerState.isOwnControlEvent).toHaveBeenCalledWith(
      "bot-1",
      "computer.takeover.granted",
      "lease-1",
    );
    expect(input.computerState.refreshComputerScreen).toHaveBeenCalledTimes(reads);
    act(() => root.unmount());
  },
);

it("reconciles a shared computer's own grant without reading the screen again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const snapshot = {
    threadId: "thread-1",
    cursor: 1,
    messages: [],
    run: null,
  } as unknown as ThreadSnapshot;
  const get = vi.fn(async () => snapshot);
  const input = syncInput({ inGroup: false, get, commitSnapshot: vi.fn() });
  input.computerState.computerRef.current = { shared: true } as never;
  vi.mocked(input.computerState.isOwnControlEvent).mockReturnValue(true);
  function Probe() {
    useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  await flush();
  get.mockClear();
  vi.mocked(input.computerState.refreshComputerScreen).mockClear();
  const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
  subscription.onEvent(
    {
      type: "computer.takeover.granted",
      payload: { leaseId: "lease-1" },
    } as unknown as ProductEvent,
    snapshot,
  );
  await flush();
  await flush();
  // The grant may still be someone else's while this tab's call is out, so the snapshot says.
  expect(get).toHaveBeenCalledTimes(1);
  expect(input.computerState.refreshComputerScreen).not.toHaveBeenCalled();
  act(() => root.unmount());
});

it.each([false, true])(
  "gives the first read no deadline but leaving the chat, in a group: %s",
  async (inGroup) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const snapshot = {
      threadId: "thread-1",
      cursor: 1,
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot;
    const read = deferred<ThreadSnapshot>();
    const get = vi.fn((_input: unknown, _options?: { signal?: AbortSignal }) => read.promise);
    const commitSnapshot = vi.fn();
    const input = syncInput({ inGroup, get, commitSnapshot });
    function Probe() {
      useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
    const loaded = subscription.loadInitial();
    // A slow link must not cut the read short: only leaving the chat cancels it.
    expect(get.mock.calls[0]![1]?.signal).toBe(subscription.signal);
    read.resolve(snapshot);
    await act(async () => {
      await expect(loaded).resolves.toBe(snapshot);
    });
    expect(commitSnapshot).toHaveBeenCalledWith(snapshot);
    act(() => root.unmount());
  },
);

it("leaves the screen to a caller that reads it itself", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const snapshot = {
    threadId: "thread-1",
    cursor: 1,
    messages: [],
    run: null,
  } as unknown as ThreadSnapshot;
  const input = syncInput({
    inGroup: false,
    get: vi.fn(async () => snapshot),
    commitSnapshot: vi.fn(),
  });
  let sync!: ReturnType<typeof useThreadSync>;
  function Probe() {
    sync = useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  vi.mocked(input.computerState.refreshComputerScreen).mockClear();
  await act(async () => {
    await sync.refreshThread("bot-1", undefined, { readScreen: false });
  });
  expect(input.computerState.refreshComputerScreen).not.toHaveBeenCalled();
  await act(async () => {
    await sync.refreshThread("bot-1");
  });
  expect(input.computerState.refreshComputerScreen).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
});

it.each([
  ["running", { status: "running" }, false],
  ["idle", null, false],
  ["running", null, true],
  ["idle", { status: "running" }, true],
])(
  "always paints a %s bot's cached chat immediately, and skips threads.head when run state changed",
  async (botStatus, run, skipsHead) => {
    await expectCachedPaint({ status: botStatus, threadStatus: botStatus }, { run }, skipsHead);
  },
);

it("checks every active run in a cached chat when deciding whether to skip threads.head", async () => {
  await expectCachedPaint(
    { status: "idle", threadStatus: "idle" },
    { run: { status: "failed" }, activeRuns: [{ status: "running" }] },
    true,
  );
});

it("ignores the bot's work in other chats when judging its own cached chat", async () => {
  await expectCachedPaint({ status: "running", threadStatus: "idle" }, { run: null }, false);
});

it("paints the cached chat when the server reports no status for it", async () => {
  await expectCachedPaint({ status: "running" }, { run: null }, false);
});

async function expectCachedPaint(
  bot: { status: string; threadStatus?: string },
  runs: Record<string, unknown>,
  skipsHead: boolean,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const cached = { botId: "bot-1", messages: [], ...runs } as unknown as ThreadSnapshot;
  queryClient.setQueryData(["thread"], cached);
  const commitSnapshot = vi.fn();
  const head = vi.fn(() => new Promise<{ threadId: string; cursor: number }>(() => {}));
  const input = syncInput({
    inGroup: false,
    get: () => new Promise<ThreadSnapshot>(() => {}),
    commitSnapshot,
    bot,
  });
  input.rpc.threads.head = head as never;
  function Probe() {
    useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  expect(commitSnapshot.mock.calls.some(([next]) => next === cached)).toBe(true);
  const sub = vi.mocked(runThreadSubscription).mock.calls.at(-1)?.[0];
  void sub?.loadInitial();
  await flush();
  expect(head).toHaveBeenCalledTimes(skipsHead ? 0 : 1);
  act(() => root.unmount());
}

it.each([false, true])(
  "drops a read that was under way when its chat was cleared, for group=%s",
  async (inGroup) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const read = deferred<ThreadSnapshot>();
    const commitSnapshot = vi.fn();
    const input = syncInput({ inGroup, get: () => read.promise, commitSnapshot });
    let controls!: ReturnType<typeof useThreadSync>;
    function Probe() {
      controls = useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const refreshing = inGroup
      ? controls.refreshGroupThread("group-1")
      : controls.refreshThread("bot-1");
    // Clearing the open chat resets its history.
    input.thread.historyEpoch.current += 1;
    read.resolve({
      ...(inGroup ? { groupId: "group-1" } : { botId: "bot-1" }),
      threadId: "thread-1",
      cursor: 1,
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot);
    await act(async () => void (await refreshing));
    expect(commitSnapshot).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(["thread"])).toBeUndefined();
    act(() => root.unmount());
  },
);

it("anchors Load earlier on the first visible row, not the whole height delta", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A fake scroller whose height can grow while the older page loads, the way
  // a streaming reply appends content at the bottom during the fetch.
  const height = { now: 1000 };
  const rowBelow = {
    offsetTop: 600,
    offsetHeight: 200,
    isConnected: true,
    getBoundingClientRect: () => ({ top: rowBelow.offsetTop - scroller.scrollTop }) as DOMRect,
  };
  const scroller = {
    scrollTop: 500,
    get scrollHeight() {
      return height.now;
    },
    querySelectorAll: (selector: string) => (selector === "[data-message-id]" ? [rowBelow] : []),
  };
  const page = { threadId: "thread-1", messages: [], olderCursor: null };
  const messages = vi.fn(async () => page);
  const snapshot = { botId: "bot-1", threadId: "thread-1", olderCursor: "cursor-1" };
  const input = syncInput({
    inGroup: false,
    get: () => new Promise<ThreadSnapshot>(() => {}),
    commitSnapshot: vi.fn(),
  });
  input.rpc = { threads: { get: input.rpc.threads.get, messages } } as never;
  input.thread = {
    ...input.thread,
    snapshot: snapshot as never,
    snapshotRef: ref(snapshot),
    updateSnapshot: vi.fn(() => {
      // Prepending the older page grows the content above the reader by 400px, of which a
      // windowed list makes up 300px itself, and the reply grows 250px at the bottom.
      height.now += 650;
      rowBelow.offsetTop += 400;
      scroller.scrollTop += 300;
    }),
    messageScroll: ref(scroller),
  } as never;
  let controls!: ReturnType<typeof useThreadSync>;
  function Probe() {
    controls = useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));

  await act(async () => void (await controls.paging.onLoadOlder()));
  await act(async () => {
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null)));
  });

  // Only the prepended page (400px) may move the reader, and only once.
  expect(scroller.scrollTop).toBe(900);
  act(() => root.unmount());
  expect(queryClient.getQueryData(["thread"])).toEqual(snapshot);
});

it.each(["history reset", "different bot", "different group", "viewport replacement"])(
  "skips a queued Load earlier scroll adjustment after %s",
  async (change) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const viewport = (scrollHeight: number) => ({
      scrollTop: 120,
      scrollHeight,
      querySelectorAll: () => [],
    });
    const original = viewport(1_000);
    const replacement = viewport(1_200);
    const scroll = ref(original as unknown as HTMLDivElement);
    const inGroup = change === "different group";
    const target = inGroup ? { groupId: "group-1" } : { botId: "bot-1" };
    const snapshot = { ...target, threadId: "thread-1", olderCursor: "cursor-1" } as never;
    const messages = vi.fn(async () => ({ threadId: "thread-1", messages: [], olderCursor: null }));
    const input = syncInput({
      inGroup,
      get: () => new Promise<ThreadSnapshot>(() => {}),
      commitSnapshot: vi.fn(),
    });
    input.rpc = { threads: { get: input.rpc.threads.get, messages } } as never;
    input.thread = {
      ...input.thread,
      snapshot,
      snapshotRef: ref(snapshot),
      updateSnapshot: vi.fn(() => {
        original.scrollHeight += 200;
      }),
      messageScroll: scroll,
    };
    let controls!: ReturnType<typeof useThreadSync>;
    function Probe() {
      controls = useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => void (await controls.paging.onLoadOlder()));
      expect(messages).toHaveBeenCalledExactlyOnceWith({ ...target, before: "cursor-1" });
      expect(input.thread.updateSnapshot).toHaveBeenCalledTimes(1);
      expect(frames).toHaveLength(1);

      if (change === "history reset") input.thread.historyEpoch.current += 1;
      if (change === "different bot") input.activeBotId.current = "bot-2";
      if (change === "different group") input.activeGroupId.current = "group-2";
      if (change === "viewport replacement")
        scroll.current = replacement as unknown as HTMLDivElement;
      act(() => frames[0]!(0));
      expect(original.scrollTop).toBe(120);
      expect(replacement.scrollTop).toBe(120);
    } finally {
      act(() => root.unmount());
      raf.mockRestore();
    }
  },
);

it.each([false, true])("snaps a remounted transcript for group=%s", async (inGroup) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The reader is at the end of bot A when the refresh starts; the bot switch
  // to A remounts the transcript before the response arrives, detaching the
  // element the snap was queued against.
  const detached = {
    scrollTop: 900,
    scrollHeight: 1000,
    clientHeight: 100,
    isConnected: true,
  };
  const mounted = {
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 100,
    isConnected: true,
  };
  const held = ref<HTMLDivElement | null>(detached as unknown as HTMLDivElement);
  const snapshot = {
    botId: "bot-1",
    threadId: "thread-1",
    messages: [],
  } as unknown as ThreadSnapshot;
  const input = syncInput({
    inGroup,
    get: () => Promise.resolve(snapshot),
    commitSnapshot: vi.fn(),
  });
  input.thread = { ...input.thread, messageScroll: held } as never;
  let controls!: ReturnType<typeof useThreadSync>;
  function Probe() {
    controls = useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));

  // The switch remounts the transcript while the request is in flight: start
  // the refresh, swap the scroller before its continuation runs.
  const pending = inGroup
    ? controls.refreshGroupThread("group-1")
    : controls.refreshThread("bot-1");
  detached.isConnected = false;
  held.current = mounted as unknown as HTMLDivElement;
  await act(async () => void (await pending));
  await act(async () => {
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null)));
  });

  expect(mounted.scrollTop).toBe(1200);
  act(() => root.unmount());
});

it.each([false, true])(
  "preserves reader intent and cleans up frames for group=%s",
  async (inGroup) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const runFrames = () => {
      const queued = [...frames.values()];
      frames.clear();
      for (const callback of queued) callback(0);
    };
    const scroller = () => {
      const element = document.createElement("div");
      Object.defineProperties(element, {
        scrollHeight: { value: 1200 },
        clientHeight: { value: 100 },
      });
      document.body.append(element);
      return element;
    };
    const held = ref<HTMLDivElement | null>(scroller());
    held.current!.scrollTop = 1100;
    const snapshot = {
      botId: "bot-1",
      threadId: "thread-1",
      messages: [],
    } as unknown as ThreadSnapshot;
    let read = deferred<ThreadSnapshot>();
    const input = syncInput({ inGroup, get: () => read.promise, commitSnapshot: vi.fn() });
    input.thread = { ...input.thread, messageScroll: held };
    let controls!: ReturnType<typeof useThreadSync>;
    function Probe() {
      controls = useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const refresh = () =>
      inGroup ? controls.refreshGroupThread("group-1") : controls.refreshThread("bot-1");
    const replace = () => {
      held.current?.remove();
      held.current = scroller();
    };
    const finish = async () => {
      await act(async () => {
        read.resolve(snapshot);
        await read.promise;
      });
      read = deferred<ThreadSnapshot>();
    };

    // A reader who scrolls the replacement while loading retains their position.
    void refresh();
    replace();
    held.current!.scrollTop = 300;
    held.current!.dispatchEvent(new Event("scroll"));
    await finish();
    runFrames();
    expect(held.current?.scrollTop).toBe(300);

    // Starting above the end never opts into sticking.
    void refresh();
    await finish();
    runFrames();
    expect(held.current?.scrollTop).toBe(300);

    // Replacement after the response still snaps if the reader has not moved.
    held.current!.scrollTop = 1100;
    void refresh();
    await finish();
    replace();
    runFrames();
    expect(held.current?.scrollTop).toBe(1200);

    // Scrolling a replacement before the frame cancels that snap too.
    void refresh();
    await finish();
    replace();
    held.current!.scrollTop = 200;
    held.current!.dispatchEvent(new Event("scroll"));
    runFrames();
    expect(held.current?.scrollTop).toBe(200);

    // A response for a chat left during the async load must not queue a snap.
    held.current!.scrollTop = 1100;
    void refresh();
    input.activeBotId.current = "bot-2";
    input.activeGroupId.current = "group-2";
    replace();
    await finish();
    expect(frames.size).toBe(0);
    expect(held.current?.scrollTop).toBe(0);
    input.activeBotId.current = inGroup ? undefined : "bot-1";
    input.activeGroupId.current = inGroup ? "group-1" : undefined;

    // A queued frame cannot move a different chat.
    held.current!.scrollTop = 1100;
    void refresh();
    await finish();
    input.activeBotId.current = "bot-2";
    input.activeGroupId.current = "group-2";
    replace();
    runFrames();
    expect(held.current?.scrollTop).toBe(0);

    input.activeBotId.current = inGroup ? undefined : "bot-1";
    input.activeGroupId.current = inGroup ? "group-1" : undefined;
    held.current!.scrollTop = 1100;
    void refresh();
    await finish();
    expect(frames.size).toBe(1);
    const lateRefresh = refresh();
    act(() => root.unmount());
    expect(frames.size).toBe(0);
    await finish();
    await lateRefresh;
    expect(frames.size).toBe(0);
    held.current?.remove();
    vi.restoreAllMocks();
  },
);

it.each([false, true])(
  "keeps the takeover screen when the thread refresh fails: %s",
  async (fails) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const running = { botId: "bot-1", state: "running", controlHolder: "none", controlBotId: null };
    const held = {
      ...running,
      controlHolder: "user",
      controlBotId: "bot-1",
      controlLeaseId: "lease-1",
    };
    const thread = (computer: object) =>
      ({ threadId: "thread-1", cursor: 1, messages: [], run: null, computer }) as never;
    const snapshot: ThreadSnapshot = thread(held);
    const afterTake = deferred<ThreadSnapshot>();
    const reads = [Promise.resolve(thread(running)), afterTake.promise];
    const get = vi.fn(() => reads[get.mock.calls.length - 1] ?? Promise.resolve(snapshot));
    const taken = deferred<{ url: string }>();
    const screenUrl = vi.fn(async () => ({ url: "https://screen.test/before" }));
    const rpc = {
      threads: { get },
      computer: {
        screenUrl,
        takeover: vi.fn(async () => ({ leaseId: "lease-1", expiresAt: "" })),
        heartbeat: vi.fn(async () => ({ ok: true })),
        release: vi.fn(async () => ({ ok: true })),
      },
    };
    const bot = { id: "bot-1", name: "Bot", status: "idle", threadStatus: "idle" };
    const input = syncInput({ inGroup: false, get, commitSnapshot: vi.fn() });
    let state!: ReturnType<typeof useComputerState>;
    let controls!: ReturnType<typeof useComputerControls>;
    let sync!: ReturnType<typeof useThreadSync>;
    function Probe() {
      state = useComputerState({
        rpc: rpc as never,
        panel: "settings",
        activeId: "bot-1",
        activeBotId: input.activeBotId,
      });
      sync = useThreadSync({ ...input, rpc: rpc as never, computerState: state });
      controls = useComputerControls({
        rpc: rpc as never,
        state,
        panel: "settings",
        active: bot as never,
        bots: [bot as never],
        botsRef: { current: [bot as never] },
        activeBotId: input.activeBotId,
        activeGroupId: input.activeGroupId,
        runStatus: undefined,
        sandboxProvider: undefined,
        refreshThread: sync.refreshThread,
        refreshGroupThread: vi.fn(),
        onUpgrade: vi.fn(),
        onSendError: vi.fn(),
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    // The full computer window is open on the running computer, its screen read.
    await act(async () => state.setComputerOpen(true));
    await act(async () => {
      await sync.refreshThread("bot-1");
    });
    await flush();
    expect(state.screenUrl).toBe("https://screen.test/before");
    // After the takeover's own read, any further read fails.
    screenUrl.mockClear();
    screenUrl.mockReturnValueOnce(taken.promise).mockRejectedValue(new Error("offline"));
    const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];

    let took!: Promise<boolean>;
    await act(async () => {
      took = controls.openComputer("bot-1", true);
    });
    // The takeover's own screen read and thread refresh are out; the live grant arrives first.
    expect(get).toHaveBeenCalledTimes(2);
    expect(screenUrl).toHaveBeenCalledTimes(1);
    const granted = {
      type: "computer.takeover.granted",
      botId: "bot-1",
      payload: { leaseId: "lease-1" },
    } as unknown as ProductEvent;
    await act(async () => {
      subscription.applyEvent(granted);
      subscription.onEvent(granted, snapshot);
    });
    await act(async () => {
      taken.resolve({ url: "https://screen.test/taken" });
      if (fails) afterTake.reject(new Error("offline"));
      else afterTake.resolve(snapshot);
      await took;
    });
    await flush();
    expect(state.computer).toMatchObject({ controlHolder: "user", controlLeaseId: "lease-1" });
    expect(state.screenUrl).toBe("https://screen.test/taken");
    expect(state.computerError).toBeNull();
    expect(screenUrl).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  },
);

it.each([false, true])(
  "keeps a search window out of the latest chat cache on exit (group: %s)",
  async (inGroup) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const input = syncInput({ inGroup, get: vi.fn(), commitSnapshot: vi.fn() });
    const messages = vi.fn(async () => ({ threadId: "thread-1", messages: [], olderCursor: null }));
    input.rpc = { threads: { get: input.rpc.threads.get, messages } } as never;
    let controls!: ReturnType<typeof useThreadSync>;
    function Probe() {
      controls = useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    input.thread.expandedHistoryThread.current = "thread-1";
    input.thread.pinnedAroundRef.current = {
      threadId: "thread-1",
      messageId: "search-hit",
      newerCursor: 6,
    };
    input.thread.snapshotRef.current = {
      threadId: "thread-1",
      ...(inGroup ? { groupId: "group-1" } : { botId: "bot-1" }),
      messages: [],
      cursor: 42,
      run: null,
      olderCursor: 5,
    };
    input.thread.snapshot = input.thread.snapshotRef.current;
    await act(async () => root.render(createElement(Probe)));
    await act(async () => void (await controls.paging.onLoadOlder()));
    expect(messages).toHaveBeenCalledOnce();
    act(() => root.unmount());
    expect(queryClient.getQueryData(["thread"])).toBeUndefined();
  },
);

it.each(["search", "ordinary", "failed"])(
  "keeps only connected history when refreshing around a %s page request",
  async (scenario) => {
    const search = scenario === "search";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const message = (seq: number) => ({
      id: `message-${seq}`,
      threadId: "thread-1",
      seq,
      role: "user" as const,
      blocks: [],
      createdAt: "2026-01-01T00:00:00Z",
    });
    const hit = message(6);
    const live = message(43);
    const latest = {
      groupId: "group-1",
      threadId: "thread-1",
      messages: [message(42), live],
      cursor: 43,
      run: null,
      olderCursor: 42,
    };
    const input = syncInput({
      inGroup: true,
      get: async () => latest,
      commitSnapshot: (next) => {
        input.thread.snapshotRef.current = next;
      },
    });
    const older = deferred<typeof latest>();
    const messages = vi.fn(() => older.promise);
    input.rpc = { threads: { get: input.rpc.threads.get, messages } } as never;
    let controls!: ReturnType<typeof useThreadSync>;
    function Probe() {
      controls = useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    if (search) {
      input.thread.expandedHistoryThread.current = latest.threadId;
      input.thread.pinnedAroundRef.current = {
        threadId: latest.threadId,
        messageId: hit.id,
        newerCursor: 6,
      };
    }
    input.thread.updateSnapshot = (update) => {
      input.thread.snapshotRef.current = update(input.thread.snapshotRef.current);
    };
    input.thread.snapshotRef.current = search
      ? { ...latest, messages: [hit, live], olderCursor: 5 }
      : { ...latest, messages: [message(41), message(42)], olderCursor: 41, cursor: 42 };
    input.thread.snapshot = input.thread.snapshotRef.current;
    await act(async () => root.render(createElement(Probe)));
    let loading!: Promise<void>;
    act(() => {
      loading = controls.paging.onLoadOlder();
    });
    expect(messages).toHaveBeenCalledOnce();
    await act(async () => void (await controls.refreshGroupThread("group-1")));
    if (scenario === "failed") {
      older.reject(new Error("offline"));
      await act(async () => {
        await expect(loading).rejects.toThrow("offline");
      });
      await act(async () => void (await controls.refreshGroupThread("group-1")));
      act(() => root.unmount());
      expect(queryClient.getQueryData(["thread"])).toEqual(latest);
      return;
    }
    const seq = search ? 4 : 40;
    older.resolve({ ...latest, messages: [message(seq)], olderCursor: seq });
    await act(async () => await loading);
    act(() => root.unmount());
    if (search) {
      expect(input.thread.snapshotRef.current?.messages.map((m) => m.seq)).toEqual([4, 6, 42, 43]);
      expect(queryClient.getQueryData(["thread"])).toBeUndefined();
      return;
    }
    expect(queryClient.getQueryData(["thread"])).toEqual({
      ...latest,
      messages: [message(40), message(41), ...latest.messages],
      olderCursor: 40,
    });
  },
);

it.each(["matching", "dismissed", "new", "leave"])(
  "checks conflicting disk warnings on a matching chat head (%s)",
  async (scenario) => {
    const stale = scenario !== "matching";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.mocked(runThreadSubscription).mockClear();
    const cached = {
      botId: "bot-1",
      threadId: "thread-1",
      cursor: 42,
      computer: {
        botId: "bot-1",
        diskFullPercent: scenario === "new" || scenario === "leave" ? 95 : undefined,
      },
      messages: [],
      olderCursor: null,
      run: null,
    } as unknown as ThreadSnapshot;
    queryClient.setQueryData(["thread"], cached);
    const get = vi.fn(async () => cached);
    const head = vi.fn(async () => ({ threadId: "thread-1", cursor: 42 }));
    const commitSnapshot = vi.fn();
    const input = syncInput({ inGroup: false, get, commitSnapshot });
    if (stale) {
      input.computerState.computerRef.current = {
        botId: "bot-1",
        diskFullPercent: scenario === "dismissed" ? 95 : undefined,
      } as ComputerStatus;
      input.computerState.commitComputer = (value) => {
        input.computerState.computerRef.current = value;
      };
    }
    input.active = { ...input.active!, threadId: "thread-1" };
    input.rpc = { threads: { get, head } } as never;

    function Probe() {
      useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
    if (scenario === "leave") {
      input.thread.snapshotRef.current = cached;
      act(() => root.unmount());
      expect(queryClient.getQueryData(["thread"])).toEqual(cached);
      return;
    }
    const initial = await subscription.loadInitial();
    expect(head).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(stale ? 1 : 0);
    if (stale) expect(input.computerState.computerRef.current).toEqual(cached.computer);
    expect(initial).toBe(cached);
    act(() => root.unmount());
  },
);

it("refetches threads.get on revisit when threads.head has moved ahead of the cache", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(runThreadSubscription).mockClear();
  const cached = {
    botId: "bot-1",
    threadId: "thread-1",
    cursor: 42,
    messages: [],
    olderCursor: null,
    run: null,
  } as unknown as ThreadSnapshot;
  const fresh = { ...cached, cursor: 45 } as unknown as ThreadSnapshot;
  queryClient.setQueryData(["thread"], cached);
  const get = vi.fn(async () => fresh);
  const head = vi.fn(async () => ({ threadId: "thread-1", cursor: 45 }));
  const commitSnapshot = vi.fn();
  const input = syncInput({ inGroup: false, get, commitSnapshot });
  input.active = { ...input.active!, threadId: "thread-1" };
  input.rpc = { threads: { get, head } } as never;

  function Probe() {
    useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
  const initial = await subscription.loadInitial();
  expect(head).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(1);
  expect(initial).toBe(fresh);
  act(() => root.unmount());
});

it.each([true, false])(
  "pages across a gap only while the original jump is open (replaced: %s)",
  async (replaced) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const message = (seq: number) => ({
      id: String(seq),
      threadId: "thread-1",
      seq,
      role: "user" as const,
      blocks: [],
      createdAt: "2026-01-01T00:00:00Z",
    });
    const pending = deferred<ThreadSnapshot>();
    const messages = vi.fn(() => pending.promise);
    const input = syncInput({
      inGroup: true,
      get: vi.fn(),
      commitSnapshot: (next) => {
        input.thread.snapshotRef.current = next;
      },
    });
    input.rpc = { threads: { messages } } as never;
    let controls!: ReturnType<typeof useThreadSync>;
    function Probe() {
      controls = useThreadSync(input);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    const snapshot = {
      groupId: "group-1",
      threadId: "thread-1",
      messages: [message(1), message(4)],
      olderCursor: null,
      cursor: 4,
      run: null,
    };
    input.thread.snapshot = input.thread.snapshotRef.current = snapshot;
    const pin = { groupId: "group-1", threadId: "thread-1", messageId: "1", newerCursor: 1 };
    input.thread.pinnedAroundRef.current = pin;
    await act(async () => root.render(createElement(Probe)));
    const loading = controls.paging.onLoadNewer!();
    await controls.paging.onLoadNewer!();
    expect(messages).toHaveBeenCalledTimes(1);
    expect(messages).toHaveBeenCalledWith({ groupId: "group-1", around: { seq: 2 } });
    if (replaced) input.thread.pinnedAroundRef.current = { ...pin };
    input.thread.snapshotRef.current = {
      ...snapshot,
      messages: [...snapshot.messages, message(5)],
      cursor: 5,
    };
    pending.resolve({ ...snapshot, messages: [message(1), message(2), message(3)] });
    await loading;
    expect(input.thread.snapshotRef.current.messages.map((m) => m.seq)).toEqual(
      replaced ? [1, 4, 5] : [1, 2, 3, 4, 5],
    );
    expect(input.thread.pinnedAroundRef.current).toEqual(replaced ? pin : null);
    act(() => root.unmount());
  },
);

it("reads the skills of a chat that came with the first load, without reading the chat again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(runThreadSubscription).mockClear();
  const primed = { botId: "bot-1", threadId: "thread-1", cursor: 1 } as ThreadSnapshot;
  const recording = [{ id: "skill-1", status: "recording" }];
  const get = vi.fn();
  const input = syncInput({ inGroup: false, get, commitSnapshot: vi.fn() });
  input.thread.bootstrappedThread.current = primed as never;
  vi.mocked(fetchFresh).mockResolvedValueOnce(recording);

  function Probe() {
    useThreadSync(input);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  await expect(vi.mocked(runThreadSubscription).mock.calls[0]![0].loadInitial()).resolves.toBe(
    primed,
  );
  await vi.waitFor(() => expect(input.thread.setTaughtSkills).toHaveBeenCalledWith(recording));
  expect(input.thread.setTaughtSkillsBotId).toHaveBeenCalledWith("bot-1");
  expect(get).not.toHaveBeenCalled();
  act(() => root.unmount());
});

it("skips routines.list while hidden, reuses fresh skills cache on switch, and loads routines lazily when opened", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(runThreadSubscription).mockClear();
  const snapshot = {
    botId: "bot-1",
    threadId: "thread-1",
    cursor: 1,
    messages: [],
    olderCursor: null,
    run: null,
  } as unknown as ThreadSnapshot;
  const routinesFn = vi.fn(async () => [{ id: "routine-1" }]);
  const skillsFn = vi.fn(async () => [{ id: "skill-1", status: "ready" }]);
  const input = syncInput({
    inGroup: false,
    get: vi.fn(async () => snapshot),
    commitSnapshot: vi.fn(),
  });
  input.queries.routines.list.queryOptions = vi.fn(
    ({ input: { botId } }: { input: { botId: string } }) => ({
      queryKey: ["routines", botId],
      queryFn: routinesFn,
    }),
  ) as never;
  input.queries.skills.list.queryOptions = vi.fn(
    ({ input: { botId } }: { input: { botId: string } }) => ({
      queryKey: ["skills", botId],
      queryFn: skillsFn,
    }),
  ) as never;

  function Probe({ routinesVisible }: { routinesVisible: boolean }) {
    const [routinesBotId, setRoutinesBotId] = useState<string | null>(null);
    const thread = { ...input.thread, routinesBotId, setRoutinesBotId };
    useThreadSync({ ...input, thread, routinesVisible });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe, { routinesVisible: false })));
  const subscription = vi.mocked(runThreadSubscription).mock.calls[0]![0];
  await act(async () => {
    await subscription.loadInitial();
  });
  await flush();
  expect(routinesFn).not.toHaveBeenCalled();
  expect(skillsFn).toHaveBeenCalledTimes(1);
  expect(fetchFresh).not.toHaveBeenCalled();

  // A second initial load within staleTime reuses cached skills without refetching.
  await act(async () => {
    await subscription.loadInitial();
  });
  await flush();
  expect(skillsFn).toHaveBeenCalledTimes(1);
  expect(routinesFn).not.toHaveBeenCalled();

  // Opening a routines-showing panel lazily loads routines.list.
  await act(async () => root.render(createElement(Probe, { routinesVisible: true })));
  await vi.waitFor(() => expect(routinesFn).toHaveBeenCalledTimes(1));
  expect(input.thread.setRoutines).toHaveBeenCalledWith([{ id: "routine-1" }]);

  // A routine that changes while the panel is closed shows when it opens again.
  await act(async () => root.render(createElement(Probe, { routinesVisible: false })));
  routinesFn.mockResolvedValue([{ id: "routine-1" }, { id: "routine-2" }]);
  await act(async () => {
    await subscription.refresh();
  });
  await act(async () => root.render(createElement(Probe, { routinesVisible: true })));
  await vi.waitFor(() =>
    expect(input.thread.setRoutines).toHaveBeenLastCalledWith([
      { id: "routine-1" },
      { id: "routine-2" },
    ]),
  );
  act(() => root.unmount());
});
