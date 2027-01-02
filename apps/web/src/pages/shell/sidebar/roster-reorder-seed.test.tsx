// @vitest-environment ctrl-dom

import type { AppBootstrap, Bot } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, useRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import type { ThreadState } from "../chat/use-thread-state";
import { useShellNavigation } from "../use-shell-navigation";
import { useSpaceBootstrap, useSpaceRoster } from "./use-space-roster";

const state = vi.hoisted(() => ({ take: vi.fn() }));
vi.mock("../../../lib/bootstrap", () => ({
  takeInitialBootstrap: state.take,
  applyAccountCapabilities: () => {},
  primeSpaceBootstrap: () => {},
  discardPrimedBootstrap: () => {},
  peekBootstrapSeed: () => undefined,
  peekLoadedBootstrap: () => undefined,
}));
vi.mock("../../../lib/calls/call-session", () => ({
  getSnapshot: () => null,
  isLeavingSession: () => false,
}));
vi.mock("../../../lib/spaces/organizations", () => ({ leaveOrganization: async () => {} }));
vi.mock("../../../lib/query/query", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  const queryClient = Object.assign(new QueryClient(), {
    getQueryData: () => undefined,
    setQueryData: () => undefined,
  });
  return {
    queryClient,
    spaceSeedKey: () => [],
    lastChatKey: () => [],
    seedOnLeave: () => undefined,
  };
});
vi.mock("../../../lib/query/rpc", () => ({
  selectedSpaceId: () => "personal",
  selectSpace: (id: string) => id,
}));
vi.mock("../../../lib/calls/tts", () => ({ speaker: { stop: () => {} } }));
vi.mock("../../../lib/query/user-error", () => ({ errorText: () => "" }));

const bot = (id: string) =>
  ({ id, spaceId: "personal", pinned: false, sectionId: null }) as unknown as Bot;
const bootstrap = (ids: string[], spaceIds: string[] = []) =>
  ({
    me: { spaceId: "personal", timezone: "UTC" },
    bots: ids.map(bot),
    groups: [],
    botSections: [],
    archivedBots: [],
    archivedGroups: [],
    spaces: spaceIds.map((id) => ({ id, name: id, bots: [], groups: [] })),
    routines: [],
  }) as unknown as AppBootstrap;

let serverOrder = ["a", "b", "c"];
const reorderCalls: unknown[] = [];
const navigation = (current: AppBootstrap) => ({ current, spaces: current.spaces });
const listSpaces = vi.fn(async () => navigation(bootstrap(serverOrder)));
const reorderSpaces = vi.fn(async () => ({ ok: true }));
const rpc = {
  spaces: { list: listSpaces, reorder: reorderSpaces },
  bots: {
    listArchived: async () => [],
    reorder: async (input: { botIds: string[] }) => {
      reorderCalls.push(input);
      serverOrder = [...input.botIds];
      return { ok: true };
    },
  },
  groups: { listArchived: async () => [] },
  me: async () => ({ spaceId: "personal" }),
} as unknown as ReturnType<typeof createSpaceRpc>;

const thread = {
  snapshotRef: { current: null },
  bootstrappedThread: { current: null },
  commitSnapshot: () => {},
  setRoutines: () => {},
  setRoutinesBotId: () => {},
} as unknown as ThreadState;

let view: {
  bots: string[];
  reorder: (s: string, t: string) => void;
  spaces: string[];
  moveSpace: ReturnType<typeof useSpaceRoster>["moveSpace"];
};

function Probe({ seed }: { seed: AppBootstrap }) {
  const { navigate, redirectKeepingOverlay } = useShellNavigation();
  const roster = useSpaceRoster({ rpc, seed, navigate, redirectKeepingOverlay });
  const openSpaceChat = useRef(() => {});
  useSpaceBootstrap({
    roster,
    thread,
    commitComputer: () => {},
    userId: "user",
    shellSpaceId: "personal",
    seed,
    startChat: undefined,
    botId: "a",
    groupId: undefined,
    chat: undefined,
    navigate,
    redirectKeepingOverlay,
    openSpaceChat,
  });
  view = {
    spaces: roster.spaces.map((space) => space.id),
    moveSpace: roster.moveSpace,
    bots: roster.bots.map((b) => b.id),
    reorder: (s, t) =>
      roster.reorderRosterBot(
        s,
        t,
        roster.bots.map((b) => b.id),
      ),
  };
  return null;
}

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  serverOrder = ["a", "b", "c"];
  reorderCalls.length = 0;
  window.history.replaceState({ idx: 0 }, "", "/app/a");
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("reordering while a seeded shell's first load is still on its way", () => {
  it("keeps a saved Space move through a late first load and builds the next move on it", async () => {
    const firstLoad = deferred<AppBootstrap>();
    state.take.mockReturnValue(firstLoad.promise);
    const refresh = deferred<ReturnType<typeof navigation>>();
    listSpaces.mockReturnValueOnce(refresh.promise);
    const visible = ["a", "b", "c"];
    const seed = bootstrap(["a"], ["a", "x", "b", "y", "c"]);
    await act(async () => {
      root.render(
        <BrowserRouter useTransitions={false}>
          <Probe seed={seed} />
        </BrowserRouter>,
      );
    });

    act(() => view.moveSpace("c", "a", visible));
    await act(flush);
    expect(reorderSpaces).toHaveBeenCalledExactlyOnceWith({ spaceIds: ["c", "a", "b"] });
    expect(listSpaces).toHaveBeenCalledOnce();

    // The first load predates the save, but includes a new Space and a different hidden order.
    await act(async () => firstLoad.resolve(bootstrap(["a"], ["a", "y", "b", "x", "c", "d"])));
    expect(view.spaces).toEqual(["c", "y", "a", "x", "b", "d"]);

    const latest = bootstrap(["a"], ["c", "b", "a", "d"]);
    listSpaces.mockResolvedValueOnce(navigation(latest));
    act(() => view.moveSpace("a", "b", visible));
    await act(flush);
    expect(reorderSpaces).toHaveBeenLastCalledWith({ spaceIds: ["c", "b", "a"] });

    // A newer refresh is authoritative, even when the first save's refresh finishes last.
    await act(async () => refresh.resolve(navigation(seed)));
    expect(view.spaces).toEqual(["c", "b", "a", "d"]);
  });

  it("keeps the new order when the first load answers with the older roster", async () => {
    const firstLoad = deferred<AppBootstrap>();
    state.take.mockReturnValue(firstLoad.promise);
    const seed = bootstrap(["a", "b", "c"]);
    await act(async () => {
      root.render(
        <BrowserRouter useTransitions={false}>
          <Probe seed={seed} />
        </BrowserRouter>,
      );
    });
    expect(view.bots).toEqual(["a", "b", "c"]);
    await act(async () => {
      view.reorder("c", "a");
    });
    expect(view.bots).toEqual(["c", "a", "b"]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(serverOrder).toEqual(["c", "a", "b"]);
    // The first load was requested before the reorder, so it carries the old order.
    await act(async () => {
      firstLoad.resolve(bootstrap(["a", "b", "c"]));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(view.bots).toEqual(["c", "a", "b"]);
  });

  it("still takes the first load's roster when nothing was reordered meanwhile", async () => {
    const firstLoad = deferred<AppBootstrap>();
    state.take.mockReturnValue(firstLoad.promise);
    await act(async () => {
      root.render(
        <BrowserRouter useTransitions={false}>
          <Probe seed={bootstrap(["a", "b", "c"])} />
        </BrowserRouter>,
      );
    });
    await act(async () => {
      firstLoad.resolve(bootstrap(["b", "c", "a", "d"]));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(view.bots).toEqual(["b", "c", "a", "d"]);
  });
});
