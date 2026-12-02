// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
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

type ScrollRequest = ReturnType<typeof useMessageJump>["scrollRequest"];
const quoteCommits = vi.fn();

function QuoteHarness({
  rpc,
  loaded,
  hookRef,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  loaded: ReturnType<typeof foldPeerReplies>;
  hookRef: { current: ReturnType<typeof useMessageJump> | null };
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeBotId = useRef<string | undefined>("bot-a");
  const activeGroupId = useRef<string | undefined>(undefined);
  const thread = {
    snapshot: null,
    commitSnapshot: quoteCommits,
    routines: [],
    setRoutines: () => undefined,
    routinesBotId: null,
    setRoutinesBotId: () => undefined,
    expandedHistoryThread: useRef<string | null>(null),
    historyEpoch: useRef(0),
    messageScroll: useRef<HTMLDivElement>(null),
    pinnedAroundRef: useRef(null),
  } as unknown as ThreadState;
  hookRef.current = useMessageJump({
    rpc,
    queries,
    thread,
    commitComputer: () => undefined,
    transcript: loaded,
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

const sourceMessage = {
  id: "source",
  threadId: "thread-a",
  seq: 1,
  role: "user" as const,
  createdAt: "2026-11-11T12:00:00.000Z",
  blocks: [{ kind: "text" as const, text: "the launch moves to friday" }],
};

/** The row the transcript has drawn for a loaded message, which is how a click finds its source. */
function drawRow(id: string) {
  const row = document.createElement("div");
  row.dataset.messageId = id;
  document.body.append(row);
  return row;
}

function mountQuoteHarness(loaded: ReturnType<typeof foldPeerReplies>, pageMessages: unknown[]) {
  const rpc = {
    threads: {
      get: vi.fn(async () => ({ threadId: "thread-a", messages: [], olderCursor: null })),
      messages: vi.fn(async () => ({
        threadId: "thread-a",
        messages: pageMessages,
        olderCursor: null,
      })),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  const hookRef: { current: ReturnType<typeof useMessageJump> | null } = { current: null };
  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a"]}>
        <QuoteHarness rpc={rpc} loaded={loaded} hookRef={hookRef} />
      </MemoryRouter>,
    ),
  );
  const request = (): ScrollRequest => hookRef.current?.scrollRequest ?? null;
  return { hookRef, request, rpc };
}

it("asks the transcript to show the quoted passage when its source is already loaded", () => {
  const loaded = foldPeerReplies([sourceMessage], { includePeerReceipts: true });
  const row = drawRow("source");
  const { hookRef, request, rpc } = mountQuoteHarness(loaded, []);
  act(() => hookRef.current?.jumpToReplyMessage("source", "moves to friday"));
  row.remove();
  expect(request()).toMatchObject({ messageId: "source", quote: "moves to friday" });
  expect(rpc.threads.messages).not.toHaveBeenCalled();
});

it("keeps the quoted passage through the fetch around a source that is not loaded", async () => {
  const loaded = foldPeerReplies([], { includePeerReceipts: true });
  const { hookRef, request, rpc } = mountQuoteHarness(loaded, [sourceMessage]);
  await act(async () => {
    hookRef.current?.jumpToReplyMessage("source", "moves to friday");
    await flush();
  });
  expect(rpc.threads.messages).toHaveBeenCalledOnce();
  expect(request()).toMatchObject({ messageId: "source", quote: "moves to friday" });
});

it("names no passage for a jump to a whole message", () => {
  const loaded = foldPeerReplies([sourceMessage], { includePeerReceipts: true });
  const row = drawRow("source");
  const { hookRef, request } = mountQuoteHarness(loaded, []);
  act(() => hookRef.current?.jumpToReplyMessage("source"));
  row.remove();
  expect(request()?.messageId).toBe("source");
  expect(request()?.quote).toBeUndefined();
});

it("leaves the chat where it is when a quoted message is gone", async () => {
  quoteCommits.mockClear();
  const loaded = foldPeerReplies([], { includePeerReceipts: true });
  const { hookRef, request, rpc } = mountQuoteHarness(loaded, [sourceMessage]);
  await act(async () => {
    hookRef.current?.jumpToReplyMessage("deleted", "moves to friday");
    await flush();
  });
  expect(rpc.threads.messages).toHaveBeenCalledOnce();
  expect(quoteCommits).not.toHaveBeenCalled();
  expect(request()).toBeNull();
});
