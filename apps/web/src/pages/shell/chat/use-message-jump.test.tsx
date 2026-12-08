// @vitest-environment jsdom

import type { Bot, ThreadSnapshot } from "@rakazo/contracts";
import type { ThreadView } from "@rakazo/core";
import { createThreadView, foldPeerReplies } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, lazy, StrictMode, Suspense, useEffect, useRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import type { NavigateFunction } from "react-router-dom";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { SpaceQueries } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useMessageJump } from "./use-message-jump";
import type { ThreadState } from "./use-thread-state";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const transcript = foldPeerReplies([], { includePeerReceipts: true });
const queries = {
  routines: {
    list: {
      queryOptions: () => ({ queryKey: ["routines"], queryFn: async () => [] }),
    },
  },
} as unknown as SpaceQueries;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

/** Thread reads held until the test releases them, so the chat can change first. */
function heldRpc() {
  const held = deferred();
  const rpc = {
    threads: {
      get: vi.fn(async () => {
        await held.promise;
        return { threadId: "thread-a", messages: [], olderCursor: null };
      }),
      messages: vi.fn(async () => {
        await held.promise;
        return { threadId: "thread-a", messages: [], olderCursor: null };
      }),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  return { rpc, release: held.resolve };
}

function Harness({
  rpc,
  locations,
  navigateRef,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  locations: string[];
  navigateRef: { current: NavigateFunction | null };
}) {
  const { kind, id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  navigateRef.current = useNavigate();
  const inGroup = kind === "group";
  const activeBotId = useRef<string | undefined>(undefined);
  activeBotId.current = inGroup ? undefined : id;
  const activeGroupId = useRef<string | undefined>(undefined);
  activeGroupId.current = inGroup ? id : undefined;
  const thread = {
    view: null,
    viewRef: useRef(null),
    snapshot: null,
    commitView: () => undefined,
    routines: [],
    setRoutines: () => undefined,
    routinesBotId: null,
    setRoutinesBotId: () => undefined,
    historyEpoch: useRef(0),
    jumpGeneration: useRef(0),
    messageScroll: useRef<HTMLDivElement>(null),
  } as unknown as ThreadState;
  useMessageJump({
    rpc,
    queries,
    thread,
    commitComputer: () => undefined,
    transcript,
    active: inGroup ? undefined : ({ id } as Bot),
    inGroup,
    groupId: inGroup ? id : undefined,
    activeBotId,
    activeGroupId,
    searchParams,
    setSearchParams,
    setPanel: () => undefined,
    setPanelState: () => undefined,
    editRoutine: () => undefined,
    resetRoutineTarget: () => undefined,
  });
  useEffect(() => {
    locations.push(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search]);
  return null;
}

it.each([
  { name: "bot", from: "/app/bot/bot-a" },
  { name: "group", from: "/app/group/group-a" },
])("leaves the chat opened while a $name jump was loading", async ({ from }) => {
  const { rpc, release } = heldRpc();
  const locations: string[] = [];
  const navigateRef: { current: NavigateFunction | null } = { current: null };
  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={[`${from}?m=message-a`]}>
        <Routes>
          <Route
            path="/app/:kind/:id"
            element={<Harness rpc={rpc} locations={locations} navigateRef={navigateRef} />}
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  expect(rpc.threads.get).toHaveBeenCalledTimes(1);

  // The user opens another chat with its settings while the jump's reads are in flight.
  act(() => navigateRef.current?.("/app/bot/bot-b?settings=models"));
  await act(async () => {
    release();
    await flush();
  });

  expect(locations.at(-1)).toBe("/app/bot/bot-b?settings=models");
});

it("strips the jump from the address once it lands in the same chat", async () => {
  const { rpc, release } = heldRpc();
  const locations: string[] = [];
  const navigateRef: { current: NavigateFunction | null } = { current: null };
  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a?m=message-a"]}>
        <Routes>
          <Route
            path="/app/:kind/:id"
            element={<Harness rpc={rpc} locations={locations} navigateRef={navigateRef} />}
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await act(async () => {
    release();
    await flush();
  });
  expect(locations.at(-1)).toBe("/app/bot/bot-a");
});

function Elsewhere({ locations }: { locations: string[] }) {
  const location = useLocation();
  useEffect(() => {
    locations.push(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search]);
  return null;
}

it.each([
  { name: "bot", from: "/app/bot/bot-a" },
  { name: "group", from: "/app/group/group-a" },
])("stays on another page opened while a $name jump was loading", async ({ from }) => {
  const { rpc, release } = heldRpc();
  const locations: string[] = [];
  const navigateRef: { current: NavigateFunction | null } = { current: null };
  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={[`${from}?m=message-a`]}>
        <Routes>
          <Route path="/app/artifacts" element={<Elsewhere locations={locations} />} />
          <Route
            path="/app/:kind/:id"
            element={<Harness rpc={rpc} locations={locations} navigateRef={navigateRef} />}
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  expect(rpc.threads.get).toHaveBeenCalledTimes(1);

  // The user leaves the chats for another page; the shell and its jump hook unmount.
  act(() => navigateRef.current?.("/app/artifacts?view=grid"));
  await act(async () => {
    release();
    await flush();
  });

  expect(locations.at(-1)).toBe("/app/artifacts?view=grid");
});

function LocationSpy({ locations }: { locations: string[] }) {
  const location = useLocation();
  useEffect(() => {
    locations.push(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search]);
  return null;
}

it.each([
  { name: "bot", from: "/app/bot/bot-a" },
  { name: "group", from: "/app/group/group-a" },
])("stays on another page that is still loading when a $name jump finishes", async ({ from }) => {
  const { rpc, release } = heldRpc();
  const locations: string[] = [];
  const navigateRef: { current: NavigateFunction | null } = { current: null };
  // The page module never finishes loading, so Suspense hides the shell instead of unmounting it.
  const Loading = lazy(() => new Promise<{ default: () => null }>(() => undefined));
  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root?.render(
      <StrictMode>
        {/* As production's router: navigations commit at once rather than in a transition. */}
        <MemoryRouter initialEntries={[`${from}?m=message-a`]} useTransitions={false}>
          <LocationSpy locations={locations} />
          <Suspense fallback={null}>
            <Routes>
              <Route path="/app/artifacts" element={<Loading />} />
              <Route
                path="/app/:kind/:id"
                element={<Harness rpc={rpc} locations={[]} navigateRef={navigateRef} />}
              />
            </Routes>
          </Suspense>
        </MemoryRouter>
      </StrictMode>,
    ),
  );

  act(() => navigateRef.current?.("/app/artifacts?view=grid"));
  await act(async () => {
    release();
    await flush();
  });

  expect(locations.at(-1)).toBe("/app/artifacts?view=grid");
});

it("keeps newer live SSE state and cancels stale jumps when jumpGeneration advances in flight", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const held = deferred<void>();
  const staleSnap = {
    threadId: "thread-a",
    botId: "bot-a",
    cursor: 2,
    olderCursor: 10,
    messages: [{ id: "m10", seq: 10, role: "user", blocks: [{ kind: "text", text: "10" }] }],
    run: null,
  } as unknown as ThreadSnapshot;
  const newerLive = {
    ...staleSnap,
    cursor: 5,
    messages: [
      ...staleSnap.messages,
      { id: "m11", seq: 11, role: "bot", blocks: [{ kind: "text", text: "11" }] },
    ],
  } as unknown as ThreadSnapshot;
  const jumpedPage = {
    threadId: "thread-a",
    olderCursor: 1,
    coveredThroughSeq: 3,
    messages: [{ id: "m2", seq: 2, role: "user", blocks: [{ kind: "text", text: "target" }] }],
  };
  const rpc = {
    threads: {
      get: vi.fn(async () => staleSnap),
      messages: vi.fn(async () => {
        await held.promise;
        return jumpedPage;
      }),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  const viewRef = {
    current: createThreadView(newerLive, "live") as ThreadView<ThreadSnapshot> | null,
  };
  const commitView = vi.fn((next: ThreadView<ThreadSnapshot> | null) => {
    viewRef.current = next;
  });
  const jumpGeneration = { current: 0 };
  const historyEpoch = { current: 0 };
  const activeBotId = { current: "bot-a" };
  const activeGroupId = { current: undefined as string | undefined };
  const emptyRoutines: never[] = [];
  const messageScroll = { current: null as HTMLDivElement | null };

  function JumpProbe({ generation }: { generation: { current: number } }) {
    const [searchParams, setSearchParams] = useSearchParams();
    useMessageJump({
      rpc,
      queries,
      thread: {
        view: viewRef.current,
        viewRef,
        snapshot: viewRef.current?.live ?? null,
        commitView,
        routines: emptyRoutines,
        setRoutines: () => undefined,
        routinesBotId: null,
        setRoutinesBotId: () => undefined,
        historyEpoch,
        jumpGeneration: generation,
        messageScroll,
      } as unknown as ThreadState,
      commitComputer: () => undefined,
      transcript,
      active: { id: "bot-a" } as Bot,
      inGroup: false,
      groupId: undefined,
      activeBotId,
      activeGroupId,
      searchParams,
      setSearchParams,
      setPanel: () => undefined,
      setPanelState: () => undefined,
      editRoutine: () => undefined,
      resetRoutineTarget: () => undefined,
    });
    return null;
  }

  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a?m=m2"]}>
        <Routes>
          <Route path="/app/bot/:id" element={<JumpProbe generation={jumpGeneration} />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await act(async () => {
    held.resolve();
    await flush();
  });
  expect(commitView).toHaveBeenCalledTimes(1);
  expect(viewRef.current?.live).toBe(newerLive);
  expect(viewRef.current?.jumpedWindow?.messages.map((m) => m.id)).toEqual(["m2"]);

  // Now simulate leaveHistory() advancing jumpGeneration while a second jump is in flight.
  commitView.mockClear();
  const heldSecond = deferred<void>();
  rpc.threads.messages = vi.fn(async () => {
    await heldSecond.promise;
    return jumpedPage;
  }) as never;
  act(() => root?.unmount());
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a?m=m2"]}>
        <Routes>
          <Route path="/app/bot/:id" element={<JumpProbe generation={jumpGeneration} />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  jumpGeneration.current += 1;
  await act(async () => {
    heldSecond.resolve();
    await flush();
  });
  expect(rpc.threads.messages).toHaveBeenCalledTimes(1);
  expect(commitView).not.toHaveBeenCalled();
});

it("retries snapshot read once when around page is ahead of snapshot, and skips scroll if still missing", async () => {
  const olderSnap = {
    threadId: "thread-a",
    cursor: 2,
    olderCursor: null,
    messages: [
      { id: "m1", seq: 1, role: "user", blocks: [{ kind: "text", text: "1" }] },
      { id: "m2", seq: 2, role: "bot", blocks: [{ kind: "text", text: "2" }] },
    ],
  } as unknown as ThreadSnapshot;
  const caughtUpSnap = {
    threadId: "thread-a",
    cursor: 12,
    olderCursor: 10,
    messages: [
      { id: "m10", seq: 10, role: "user", blocks: [{ kind: "text", text: "10" }] },
      { id: "m11", seq: 11, role: "bot", blocks: [{ kind: "text", text: "11" }] },
      { id: "m12", seq: 12, role: "bot", blocks: [{ kind: "text", text: "12" }] },
    ],
  } as unknown as ThreadSnapshot;
  const aheadPage = {
    threadId: "thread-a",
    olderCursor: 10,
    coveredThroughSeq: 11,
    messages: [
      { id: "m10", seq: 10, role: "user", blocks: [{ kind: "text", text: "10" }] },
      { id: "m11", seq: 11, role: "bot", blocks: [{ kind: "text", text: "11" }] },
    ],
  };

  async function runJump(snaps: ThreadSnapshot[]) {
    let call = 0;
    const rpc = {
      threads: {
        get: vi.fn(async () => snaps[Math.min(call++, snaps.length - 1)]!),
        messages: vi.fn(async () => aheadPage),
      },
    } as unknown as ReturnType<typeof createSpaceRpc>;
    const viewRef = { current: null as ThreadView<ThreadSnapshot> | null };
    const lastScroll: { current: { messageId: string; nonce: number } | null } = { current: null };
    const jumpGeneration = { current: 0 };
    const historyEpoch = { current: 0 };
    const activeBotId = { current: "bot-a" };
    const activeGroupId = { current: undefined as string | undefined };
    const emptyRoutines: never[] = [];
    const messageScroll = { current: null as HTMLDivElement | null };

    function Probe() {
      const [searchParams, setSearchParams] = useSearchParams();
      const { scrollRequest } = useMessageJump({
        rpc,
        queries,
        thread: {
          view: viewRef.current,
          viewRef,
          snapshot: viewRef.current?.live ?? null,
          commitView: (next: ThreadView<ThreadSnapshot> | null) => {
            viewRef.current = next;
          },
          routines: emptyRoutines,
          setRoutines: () => undefined,
          routinesBotId: null,
          setRoutinesBotId: () => undefined,
          historyEpoch,
          jumpGeneration,
          messageScroll,
        } as unknown as ThreadState,
        commitComputer: () => undefined,
        transcript,
        active: { id: "bot-a" } as Bot,
        inGroup: false,
        groupId: undefined,
        activeBotId,
        activeGroupId,
        searchParams,
        setSearchParams,
        setPanel: () => undefined,
        setPanelState: () => undefined,
        editRoutine: () => undefined,
        resetRoutineTarget: () => undefined,
      });
      lastScroll.current = scrollRequest;
      return null;
    }

    const container = document.createElement("div");
    root = createRoot(container);
    act(() =>
      root?.render(
        <MemoryRouter initialEntries={["/app/bot/bot-a?m=m10"]}>
          <Routes>
            <Route path="/app/bot/:id" element={<Probe />} />
          </Routes>
        </MemoryRouter>,
      ),
    );
    await act(flush);
    const result = {
      getCalls: vi.mocked(rpc.threads.get).mock.calls.length,
      visibleIds: (
        viewRef.current?.jumpedWindow?.messages ??
        viewRef.current?.live.messages ??
        []
      ).map((m) => m.id),
      scrollTarget: lastScroll.current?.messageId ?? null,
    };
    act(() => root?.unmount());
    root = null;
    return result;
  }

  expect(await runJump([olderSnap, caughtUpSnap])).toEqual({
    getCalls: 2,
    visibleIds: ["m10", "m11", "m12"],
    scrollTarget: "m10",
  });
  expect(await runJump([olderSnap, olderSnap])).toEqual({
    getCalls: 2,
    visibleIds: ["m1", "m2"],
    scrollTarget: null,
  });
});

it("jumpToUnread handles cross-page jumps via jumpToMessage and cancels stale fetches on in-page jump", async () => {
  let held = deferred<void>();
  const m = (id: string, seq: number) => ({
    id,
    seq,
    role: "bot",
    blocks: [{ kind: "text", text: id }],
  });
  const liveSnap = {
    threadId: "t1",
    botId: "bot-a",
    cursor: 5,
    olderCursor: 10,
    messages: [m("m10", 10)],
    run: null,
  } as unknown as ThreadSnapshot;
  const jumpedPage = {
    threadId: "t1",
    olderCursor: 1,
    coveredThroughSeq: 3,
    messages: [m("m2", 2)],
  };
  const rpc = {
    threads: {
      get: vi.fn(async () => liveSnap),
      messages: vi.fn(async () => {
        await held.promise;
        return jumpedPage;
      }),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  const viewRef = {
    current: createThreadView(liveSnap, "live") as ThreadView<ThreadSnapshot> | null,
  };
  const commitView = vi.fn((next: ThreadView<ThreadSnapshot> | null) => {
    viewRef.current = next;
  });
  const noop = () => {};
  const noops = Object.fromEntries(
    "commitComputer setPanel setPanelState editRoutine resetRoutineTarget"
      .split(" ")
      .map((k) => [k, noop]),
  );
  let jump!: ReturnType<typeof useMessageJump>;

  function Probe() {
    const [searchParams, setSearchParams] = useSearchParams();
    const thread = {
      view: viewRef.current,
      viewRef,
      snapshot: viewRef.current?.live ?? null,
      commitView,
      routines: [],
      setRoutines: noop,
      routinesBotId: null,
      setRoutinesBotId: noop,
      historyEpoch: useRef(0),
      jumpGeneration: useRef(0),
      messageScroll: useRef(null),
    };
    jump = useMessageJump({
      ...noops,
      rpc,
      queries,
      thread,
      transcript,
      active: { id: "bot-a" },
      inGroup: false,
      activeBotId: useRef("bot-a"),
      activeGroupId: useRef(undefined),
      searchParams,
      setSearchParams,
    } as unknown as Parameters<typeof useMessageJump>[0]);
    return null;
  }

  root = createRoot(document.createElement("div"));
  const app = (
    <MemoryRouter initialEntries={["/app/bot/bot-a"]}>
      <Routes>
        <Route path="/app/bot/:id" element={<Probe />} />
      </Routes>
    </MemoryRouter>
  );
  act(() => root?.render(app));
  act(() => void jump.jumpToUnread("cross-page", "m2"));
  expect(rpc.threads.messages).toHaveBeenCalledWith({
    botId: "bot-a",
    around: { messageId: "m2" },
  });
  await act(() => jump.jumpToUnread("in-page", "m10"));
  expect(jump.scrollRequest?.messageId).toBe("m10");
  await act(async () => {
    held.resolve();
    await flush();
  });
  expect(commitView).not.toHaveBeenCalled();

  held = deferred<void>();
  act(() => void jump.jumpToUnread("cross-page", "m2"));
  await act(async () => {
    held.resolve();
    await flush();
  });
  expect(commitView).toHaveBeenCalledTimes(1);
  expect([
    viewRef.current?.jumpedWindow?.messages.map((x) => x.id),
    jump.scrollRequest?.messageId,
  ]).toEqual([["m2"], "m2"]);
});
