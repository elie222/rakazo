// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
import type { UnreadJumpOutcome } from "@rakazo/core";
import { foldPeerReplies } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type { RefObject } from "react";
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

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
  }),
}));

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

it("opens a cross-page unread window, probes past hidden/own runs, loads newer pages, and returns to live", async () => {
  const msg = (seq: number, role: "bot" | "user" = "bot", text = `msg-${seq}`) => ({
    id: `m${seq}`,
    threadId: "thread-a",
    seq,
    role,
    createdAt: new Date(2026, 0, 1, 10, seq).toISOString(),
    blocks: text ? [{ kind: "text" as const, text }] : [],
  });
  const latestSnap = {
    threadId: "thread-a",
    botId: "bot-a",
    cursor: 200,
    olderCursor: 150,
    run: null,
    messages: [msg(150), msg(151)],
  };
  const rpc = {
    threads: {
      get: vi.fn(async () => structuredClone(latestSnap)),
      messages: vi.fn(async (input: { around?: { seq?: number } }) => {
        const seq = input.around?.seq;
        if (seq === 10) {
          return {
            threadId: "thread-a",
            olderCursor: 5,
            coveredThroughSeq: 14,
            messages: [msg(5), msg(10, "user"), msg(11, "bot", "")],
          };
        }
        if (seq === 15) {
          return {
            threadId: "thread-a",
            olderCursor: 10,
            coveredThroughSeq: 20,
            messages: [msg(15, "bot", "First visible unread")],
          };
        }
        return {
          threadId: "thread-a",
          olderCursor: 15,
          coveredThroughSeq: 150,
          messages: [msg(15, "bot", "First visible unread"), msg(149, "bot")],
        };
      }),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;

  let api!: ReturnType<typeof useMessageJump>;
  let snapshotRefExternal!: RefObject<typeof latestSnap | null>;
  const committed = {
    current: null as {
      messages: { id: string }[];
      olderCursor: number | null;
      cursor?: number;
    } | null,
  };
  let expandedHistoryExternal!: { current: string | null };
  let newerCursor: number | null = null;

  function UnreadHarness() {
    const [searchParams, setSearchParams] = useSearchParams();
    const activeBotId = useRef<string | undefined>("bot-a");
    const activeGroupId = useRef<string | undefined>(undefined);
    const snapshotRef = useRef<typeof latestSnap | null>(latestSnap);
    snapshotRefExternal = snapshotRef;
    const expandedHistoryThread = useRef<string | null>(null);
    expandedHistoryExternal = expandedHistoryThread;
    const thread = {
      snapshot: snapshotRef.current,
      snapshotRef,
      newerCursor,
      setNewerCursor: (next: number | null) => {
        newerCursor = next;
      },
      commitSnapshot: (next: typeof latestSnap | null) => {
        snapshotRef.current = next;
        committed.current = next;
      },
      routines: [],
      setRoutines: () => undefined,
      routinesBotId: null,
      setRoutinesBotId: () => undefined,
      expandedHistoryThread,
      historyEpoch: useRef(0),
      messageScroll: useRef<HTMLDivElement>(null),
      pinnedAroundRef: useRef(null),
    } as unknown as ThreadState;
    api = useMessageJump({
      rpc,
      queries,
      thread,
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
      unread: { afterSeq: 9, meId: "me", showToolActivity: false },
    });
    return null;
  }

  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot-a"]}>
        <UnreadHarness />
      </MemoryRouter>,
    ),
  );

  let outcome: UnreadJumpOutcome = "aborted";
  await act(async () => {
    // Simulate a live SSE arrival that bumped snapshotRef before jumpToUnread finishes committing.
    snapshotRefExternal.current = {
      ...latestSnap,
      cursor: 201,
      messages: [...latestSnap.messages, msg(152)],
    };
    outcome = await api.jumpToUnread(9, { meId: "me", showToolActivity: false });
  });
  expect(outcome).toBe("landed");
  expect(api.scrollRequest).toMatchObject({ messageId: "m15", align: "start" });
  expect(newerCursor).toBe(15);
  expect(committed.current?.olderCursor).toBe(5);
  expect(committed.current?.cursor).toBe(201);

  await act(async () => {
    await api.loadNewer();
  });
  expect(newerCursor).toBeNull();

  // Jumping again opens a bounded window and showLatest drops it back to the live tail (with m152 intact).
  await act(async () => {
    await api.jumpToUnread(9, { meId: "me", showToolActivity: false });
  });
  expect(newerCursor).toBe(15);
  act(() => api.showLatest());
  expect(newerCursor).toBeNull();
  expect(committed.current?.messages.map((m) => m.id)).toEqual(["m150", "m151", "m152"]);

  // Calling showLatest when no pinned window is open preserves expandedHistoryThread.
  expandedHistoryExternal.current = "thread-a";
  act(() => api.showLatest());
  expect(expandedHistoryExternal.current).toBe("thread-a");
});
