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
import type { ComputerState } from "../computers/use-computer";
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
function heldRpc(withTarget = false) {
  const held = deferred();
  const rpc = {
    threads: {
      get: vi.fn(async () => {
        await held.promise;
        return { threadId: "thread-a", messages: [], olderCursor: null };
      }),
      messages: vi.fn(async ({ around }: { around: { messageId: string } }) => {
        await held.promise;
        const messages = withTarget ? [{ id: around.messageId, seq: 1, blocks: [] }] : [];
        return { threadId: "thread-a", messages, olderCursor: null };
      }),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  return { rpc, release: held.resolve, reject: held.reject };
}

function Harness({
  rpc,
  locations,
  navigateRef,
  jumpRef,
  commitSnapshot = () => undefined,
  commitComputer = () => undefined,
  computerOpen = false,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  locations: string[];
  jumpRef?: { current: ((id: string) => void) | null };
  commitSnapshot?: ThreadState["commitSnapshot"];
  commitComputer?: ComputerState["commitComputer"];
  computerOpen?: boolean;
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
    commitSnapshot,
    routines: [],
    setRoutines: () => undefined,
    routinesBotId: null,
    setRoutinesBotId: () => undefined,
    expandedHistoryThread: useRef<string | null>(null),
    historyEpoch: useRef(0),
    messageScroll: useRef<HTMLDivElement>(null),
    pinnedAroundRef: useRef(null),
  } as unknown as ThreadState;
  const jump = useMessageJump({
    rpc,
    queries,
    thread,
    computerState: { commitComputer, computerOpenRef: { current: computerOpen } },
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
  if (jumpRef) jumpRef.current = jump.jumpToReplyMessage;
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

it.each(["success", "failure"])(
  "cleans up a same-chat message link after read %s",
  async (outcome) => {
    const { rpc, release, reject } = heldRpc();
    const commitSnapshot = vi.fn();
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
              element={
                <Harness
                  commitSnapshot={commitSnapshot}
                  rpc={rpc}
                  locations={locations}
                  navigateRef={navigateRef}
                />
              }
            />
          </Routes>
        </MemoryRouter>,
      ),
    );
    await act(async () => {
      if (outcome === "failure") reject(new Error("History unavailable"));
      else release();
      await flush();
    });
    expect(commitSnapshot).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    expect(locations.at(-1)).toBe("/app/bot/bot-a");
  },
);

it("keeps a reply click ahead of a pending link when routines refresh", async () => {
  const { rpc, release } = heldRpc(true);
  const commitSnapshot = vi.fn();
  const jumpRef: { current: ((id: string) => void) | null } = { current: null };
  const navigateRef: { current: NavigateFunction | null } = { current: null };
  const locations: string[] = [];
  root = createRoot(document.createElement("div"));
  const render = () =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a?m=message-a"]}>
        <Routes>
          <Route
            path="/app/:kind/:id"
            element={
              <Harness
                rpc={rpc}
                locations={locations}
                navigateRef={navigateRef}
                jumpRef={jumpRef}
                commitSnapshot={commitSnapshot}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );
  act(render);
  act(() => jumpRef.current?.("message-b"));
  // Harness supplies a new routines list on render.
  act(render);
  await act(async () => {
    release();
    await flush();
  });
  expect(commitSnapshot).toHaveBeenCalledTimes(1);
  expect(commitSnapshot.mock.calls[0]?.[0].messages[0]?.id).toBe("message-b");
  expect(locations.at(-1)).toBe("/app/bot/bot-a");
});

it.each(["group/group-a", "bot/bot-a"])(
  "keeps the open computer's status when a reply jump in %s loads older messages",
  async (chat) => {
    const { rpc, release } = heldRpc(chat.startsWith("group"));
    const commitSnapshot = vi.fn();
    const commitComputer = vi.fn();
    const jumpRef: { current: ((id: string) => void) | null } = { current: null };
    root = createRoot(document.createElement("div"));
    act(() =>
      root?.render(
        <MemoryRouter initialEntries={[`/app/${chat}`]}>
          <Routes>
            <Route
              path="/app/:kind/:id"
              element={
                <Harness
                  rpc={rpc}
                  locations={[]}
                  navigateRef={{ current: null }}
                  jumpRef={jumpRef}
                  commitSnapshot={commitSnapshot}
                  commitComputer={commitComputer}
                  computerOpen
                />
              }
            />
          </Routes>
        </MemoryRouter>,
      ),
    );
    act(() => jumpRef.current?.("message-old"));
    await act(async () => {
      release();
      await flush();
    });
    expect(commitSnapshot).toHaveBeenCalledOnce();
    expect(commitComputer).not.toHaveBeenCalled();
  },
);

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

it("drops pending history when the same chat replaces its jump URL", async () => {
  const { rpc, release } = heldRpc(true);
  const commitSnapshot = vi.fn();
  const navigateRef: { current: NavigateFunction | null } = { current: null };
  root = createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/group/group-a?m=message-a"]}>
        <Routes>
          <Route
            path="/app/:kind/:id"
            element={
              <Harness
                rpc={rpc}
                locations={[]}
                navigateRef={navigateRef}
                commitSnapshot={commitSnapshot}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  expect(rpc.threads.messages).toHaveBeenCalledTimes(1);
  act(() => navigateRef.current?.("/app/group/group-a", { replace: true }));
  await act(async () => {
    release();
    await flush();
  });
  expect(commitSnapshot).not.toHaveBeenCalled();
});

it("keeps a repeated jump in the URL until its current reads finish", async () => {
  const first = heldRpc(true);
  const second = heldRpc(true);
  const rpc = second.rpc;
  vi.mocked(rpc.threads.get).mockImplementationOnce(first.rpc.threads.get);
  vi.mocked(rpc.threads.messages).mockImplementationOnce(first.rpc.threads.messages);
  const locations: string[] = [];
  const navigateRef: { current: NavigateFunction | null } = { current: null };
  const commitSnapshot = vi.fn();
  root = createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <StrictMode>
        <MemoryRouter initialEntries={["/app/group/group-a?m=message-a"]}>
          <Routes>
            <Route
              path="/app/:kind/:id"
              element={
                <Harness
                  rpc={rpc}
                  locations={locations}
                  navigateRef={navigateRef}
                  commitSnapshot={commitSnapshot}
                />
              }
            />
          </Routes>
        </MemoryRouter>
      </StrictMode>,
    ),
  );
  expect(rpc.threads.messages).toHaveBeenCalledTimes(2);
  await act(async () => {
    first.release();
    await flush();
  });
  expect(locations.at(-1)).toBe("/app/group/group-a?m=message-a");
  await act(async () => {
    second.release();
    await flush();
  });
  expect(commitSnapshot).toHaveBeenCalledTimes(1);
  expect(locations.at(-1)).toBe("/app/group/group-a");
});
