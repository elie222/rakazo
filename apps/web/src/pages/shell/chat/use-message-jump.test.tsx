// @vitest-environment jsdom

import type { Bot, ThreadMessage } from "@rakazo/contracts";
import type { TaskThread } from "@rakazo/core";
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
import type { TaskThreadsValue } from "./tasks/task-model";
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

const noTasks: TaskThreadsValue = { selectedId: null, open: () => undefined, resolved: new Set() };

function Harness({
  rpc,
  locations,
  navigateRef,
  tasks = noTasks,
  jump,
  commitSnapshot = () => undefined,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  locations: string[];
  navigateRef: { current: NavigateFunction | null };
  tasks?: TaskThreadsValue;
  jump?: { current: ReturnType<typeof useMessageJump> | null };
  commitSnapshot?: () => void;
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
  const jumped = useMessageJump({
    rpc,
    queries,
    thread,
    commitComputer: () => undefined,
    view: { transcript, tasks: { context: tasks } },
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
  if (jump) jump.current = jumped;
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

/** A chat whose only task's card it leaves out, as a stopped task's is. */
function hiddenCard() {
  const open = vi.fn();
  const task = { agentId: "agent-b", messageId: "card", cardMessageIds: ["card"] } as TaskThread;
  const tasks: TaskThreadsValue = {
    selectedId: null,
    open,
    resolved: new Set(),
    tasks: new Map([[task.agentId, task]]),
    layout: { hidden: new Set(["card"]), lead: new Map(), clusters: new Map() },
  };
  const card = {
    id: "card",
    threadId: "thread-a",
    seq: 1,
    role: "bot",
    blocks: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  } as ThreadMessage;
  const rpc = {
    threads: {
      get: vi.fn(async () => ({ threadId: "thread-a", messages: [card], olderCursor: null })),
      messages: vi.fn(async () => ({ threadId: "thread-a", messages: [card], olderCursor: null })),
    },
  } as unknown as ReturnType<typeof createSpaceRpc>;
  return { open, tasks, rpc };
}

it("opens the task when a reply points to a card the chat leaves out", () => {
  const { open, tasks, rpc } = hiddenCard();
  const jump: { current: ReturnType<typeof useMessageJump> | null } = { current: null };
  root = createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a"]}>
        <Routes>
          <Route
            path="/app/:kind/:id"
            element={
              <Harness
                rpc={rpc}
                locations={[]}
                navigateRef={{ current: null }}
                tasks={tasks}
                jump={jump}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  act(() => jump.current?.jumpToReplyMessage("card"));
  expect(open).toHaveBeenCalledWith("agent-b");
  expect(rpc.threads.messages).not.toHaveBeenCalled();
});

it("opens the task when a link or search hit lands on a card the chat leaves out", async () => {
  const { open, tasks, rpc } = hiddenCard();
  const jump: { current: ReturnType<typeof useMessageJump> | null } = { current: null };
  root = createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a?m=card"]}>
        <Routes>
          <Route
            path="/app/:kind/:id"
            element={
              <Harness
                rpc={rpc}
                locations={[]}
                navigateRef={{ current: null }}
                tasks={tasks}
                jump={jump}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await act(async () => {
    await flush();
  });
  expect(open).toHaveBeenCalledWith("agent-b");
  // The transcript is never asked to scroll to a row it does not draw.
  expect(jump.current?.scrollRequest).toBeNull();
});

it("keeps a task opened from a reply when an older jump finishes loading after it", async () => {
  const { open, tasks } = hiddenCard();
  const { rpc, release } = heldRpc();
  const commitSnapshot = vi.fn();
  const jump: { current: ReturnType<typeof useMessageJump> | null } = { current: null };
  root = createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/app/bot/bot-a?m=message-a"]}>
        <Routes>
          <Route
            path="/app/:kind/:id"
            element={
              <Harness
                rpc={rpc}
                locations={[]}
                navigateRef={{ current: null }}
                tasks={tasks}
                jump={jump}
                commitSnapshot={commitSnapshot}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  expect(rpc.threads.get).toHaveBeenCalledTimes(1);

  act(() => jump.current?.jumpToReplyMessage("card"));
  await act(async () => {
    release();
    await flush();
  });

  expect(open).toHaveBeenCalledWith("agent-b");
  expect(commitSnapshot).not.toHaveBeenCalled();
});
