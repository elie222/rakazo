// @vitest-environment jsdom

import type { Bot, ThreadSnapshot } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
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
    snapshot: null,
    commitSnapshot: () => undefined,
    routines: [],
    setRoutines: () => undefined,
    routinesBotId: null,
    setRoutinesBotId: () => undefined,
    expandedHistoryThread: useRef<string | null>(null),
    historyEpoch: useRef(0),
    messageScroll: useRef<HTMLDivElement>(null),
    pinnedAroundRef: useRef(null),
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

it("jumpToUnread handles in-page, cross-page folded child_bot targets, stale cancellation, and failure", async () => {
  let held = deferred<void>();
  let failNext = false;
  const textMsg = (id: string, seq: number) => ({
    id,
    threadId: "t1",
    seq,
    role: "bot" as const,
    createdAt: "2026-01-01T00:00:00Z",
    blocks: [{ kind: "text" as const, text: id }],
  });
  const childAnnouncement = {
    id: "m119",
    threadId: "t1",
    seq: 119,
    role: "bot" as const,
    createdAt: "2026-01-01T00:00:00Z",
    blocks: [{ kind: "child_bot" as const, botId: "c1", name: "Helper", status: "created" }],
  };
  const liveSnap = {
    threadId: "t1",
    botId: "bot-a",
    cursor: 200,
    olderCursor: 190,
    messages: [textMsg("m190", 190), textMsg("m200", 200)],
    run: null,
  } as unknown as ThreadSnapshot;
  const jumpedPage = {
    threadId: "t1",
    olderCursor: 100,
    messages: [childAnnouncement, textMsg("m120", 120)],
  };
  const rpc = {
    threads: {
      get: vi.fn(async () => liveSnap),
      messages: vi.fn(async () => {
        await held.promise;
        if (failNext) throw new Error("offline");
        return jumpedPage;
      }),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  const commitSnapshot = vi.fn();
  const pinnedAroundRef: { current: ThreadState["pinnedAroundRef"]["current"] } = { current: null };
  const expandedHistoryThread: { current: string | null } = { current: null };
  let jump!: ReturnType<typeof useMessageJump>;

  function Probe() {
    const [searchParams, setSearchParams] = useSearchParams();
    const thread = {
      snapshot: liveSnap,
      commitSnapshot,
      routines: [],
      setRoutines: () => undefined,
      routinesBotId: null,
      setRoutinesBotId: () => undefined,
      expandedHistoryThread,
      historyEpoch: useRef(0),
      messageScroll: useRef(null),
      pinnedAroundRef,
    } as unknown as ThreadState;
    jump = useMessageJump({
      rpc,
      queries,
      thread,
      commitComputer: () => undefined,
      transcript: foldPeerReplies(liveSnap.messages, { includePeerReceipts: true }),
      active: { id: "bot-a" } as Bot,
      inGroup: false,
      groupId: undefined,
      activeBotId: useRef("bot-a"),
      activeGroupId: useRef(undefined),
      searchParams,
      setSearchParams,
      setPanel: () => undefined,
      setPanelState: () => undefined,
      editRoutine: () => undefined,
      resetRoutineTarget: () => undefined,
    });
    return null;
  }

  root = createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a"]}>
        <Routes>
          <Route path="/app/bot/:id" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    ),
  );

  // An in-page jump cancels an in-flight cross-page fetch and scrolls directly.
  let cancelledCross!: Promise<boolean>;
  act(() => {
    cancelledCross = jump.jumpToUnread("cross-page", "m119");
  });
  expect(rpc.threads.messages).toHaveBeenCalledWith({
    botId: "bot-a",
    around: { messageId: "m119" },
  });
  let inPageResult = false;
  await act(async () => {
    inPageResult = await jump.jumpToUnread("in-page", "m200");
  });
  expect(inPageResult).toBe(true);
  expect(jump.scrollRequest?.messageId).toBe("m200");

  await act(async () => {
    held.resolve();
    expect(await cancelledCross).toBe(false);
    await flush();
  });
  expect(commitSnapshot).not.toHaveBeenCalled();

  // Cross-page jump targeting a folded child_bot announcement lands on its prose host (m120).
  held = deferred<void>();
  let landedCross!: Promise<boolean>;
  act(() => {
    landedCross = jump.jumpToUnread("cross-page", "m119");
  });
  await act(async () => {
    held.resolve();
    expect(await landedCross).toBe(true);
    await flush();
  });
  expect(commitSnapshot).toHaveBeenCalledTimes(1);
  expect(pinnedAroundRef.current).toEqual({
    botId: "bot-a",
    messageId: "m120",
    threadId: "t1",
    newerCursor: 120,
  });
  expect(jump.scrollRequest?.messageId).toBe("m120");

  // Network failure returns false so the pill stays retryable.
  held = deferred<void>();
  failNext = true;
  let failedCross!: Promise<boolean>;
  act(() => {
    failedCross = jump.jumpToUnread("cross-page", "m119");
  });
  await act(async () => {
    held.resolve();
    expect(await failedCross).toBe(false);
    await flush();
  });
});

it("returns false and does not record landedJump when targetInPage is false or in-page target is missing (M2, M4)", async () => {
  const textMsg = (id: string, seq: number) => ({
    id,
    threadId: "t1",
    seq,
    role: "bot" as const,
    createdAt: "2026-01-01T00:00:00Z",
    blocks: [{ kind: "text" as const, text: id }],
  });
  const liveSnap = {
    threadId: "t1",
    botId: "bot-a",
    cursor: 200,
    olderCursor: 190,
    messages: [textMsg("m190", 190), textMsg("m200", 200)],
    run: null,
  } as unknown as ThreadSnapshot;
  let pageMessages = [textMsg("m190", 190), textMsg("m200", 200)];
  const rpc = {
    threads: {
      get: vi.fn(async () => liveSnap),
      messages: vi.fn(async () => ({
        threadId: "t1",
        olderCursor: 190,
        messages: pageMessages,
      })),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  const commitSnapshot = vi.fn();
  const pinnedAroundRef: { current: ThreadState["pinnedAroundRef"]["current"] } = { current: null };
  let jump!: ReturnType<typeof useMessageJump>;

  function Probe({ botId }: { botId: string }) {
    const [searchParams, setSearchParams] = useSearchParams();
    const activeBotId = useRef<string | undefined>(botId);
    activeBotId.current = botId;
    const thread = {
      snapshot: liveSnap,
      commitSnapshot,
      routines: [],
      setRoutines: () => undefined,
      routinesBotId: null,
      setRoutinesBotId: () => undefined,
      expandedHistoryThread: useRef<string | null>(null),
      historyEpoch: useRef(0),
      messageScroll: useRef(null),
      pinnedAroundRef,
    } as unknown as ThreadState;
    jump = useMessageJump({
      rpc,
      queries,
      thread,
      commitComputer: () => undefined,
      transcript: foldPeerReplies(liveSnap.messages, { includePeerReceipts: true }),
      active: { id: botId } as Bot,
      inGroup: false,
      groupId: undefined,
      activeBotId,
      activeGroupId: useRef(undefined),
      searchParams,
      setSearchParams,
      setPanel: () => undefined,
      setPanelState: () => undefined,
      editRoutine: () => undefined,
      resetRoutineTarget: () => undefined,
    });
    return null;
  }

  root = createRoot(document.createElement("div"));
  const renderBot = (botId: string) =>
    act(() =>
      root?.render(
        <MemoryRouter initialEntries={[`/app/bot/${botId}`]}>
          <Routes>
            <Route path="/app/bot/:id" element={<Probe botId={botId} />} />
          </Routes>
        </MemoryRouter>,
      ),
    );
  renderBot("bot-a");

  // Missing target in fetched page falls back to latest: must return false and not record landing.
  let fallbackResult = true;
  await act(async () => {
    fallbackResult = await jump.jumpToUnread("cross-page", "m101");
    await flush();
  });
  expect(fallbackResult).toBe(false);
  expect(jump.landedJump).toBeNull();
  expect(jump.scrollRequest).toBeNull();

  // Missing in-page target returns false without setting scrollRequest or landedJump.
  let missingInPage = true;
  await act(async () => {
    missingInPage = await jump.jumpToUnread("in-page", "m-missing");
  });
  expect(missingInPage).toBe(false);
  expect(jump.landedJump).toBeNull();
  expect(jump.scrollRequest).toBeNull();

  // Confirmed cross-page landing returns true and records landedJump, then clears on chat switch.
  pageMessages = [textMsg("m100", 100), textMsg("m101", 101)];
  let landedResult = false;
  await act(async () => {
    landedResult = await jump.jumpToUnread("cross-page", "m101");
    await flush();
  });
  expect(landedResult).toBe(true);
  expect(jump.landedJump?.ids).toEqual(["m101"]);

  renderBot("bot-b");
  expect(jump.landedJump).toBeNull();
  renderBot("bot-a");
  expect(jump.landedJump).toBeNull();
});
