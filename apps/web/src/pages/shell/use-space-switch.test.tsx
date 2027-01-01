// @vitest-environment ctrl-dom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import type { NavigateFunction } from "react-router-dom";
import { BrowserRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcClient } from "../../lib/query/rpc";
import { createBotInSpace } from "./bots/create-bot-in-space";
import type * as SpaceSwitch from "./space-switch";
import { useShellNavigation } from "./use-shell-navigation";
import { useOpenSpaceChat } from "./use-space-switch";

const state = vi.hoisted(() => ({
  create: vi.fn(),
  prime: vi.fn(),
  discard: vi.fn(),
  seed: vi.fn(),
  firstFrame: vi.fn(),
  select: vi.fn(),
  cached: vi.fn(),
  call: vi.fn(),
  leavingSession: vi.fn(),
  remount: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("../../lib/bootstrap", () => ({
  primeSpaceBootstrap: state.prime,
  discardPrimedBootstrap: state.discard,
  seedPrimedBootstrap: state.seed,
}));
vi.mock("../../lib/chat/first-frame", () => ({ firstFrameThread: state.firstFrame }));
vi.mock("../../lib/bootstrap-target", () => ({
  initialBootstrapTarget: () => ({ botId: "target" }),
}));
vi.mock("../../lib/calls/call-session", () => ({
  getSnapshot: state.call,
  isLeavingSession: state.leavingSession,
}));
vi.mock("../../lib/spaces/organizations", () => ({ leaveOrganization: async () => {} }));
vi.mock("../../lib/query/query", () => ({
  queryClient: { getQueryData: state.cached },
  spaceQueries: () => ({}),
  spaceSeedKey: () => [],
}));
vi.mock("../../lib/query/rpc", () => ({
  rpcForSpace: () => ({ bots: { create: state.create } }),
  selectedSpaceId: () => "old-space",
  selectSpace: state.select,
}));
vi.mock("../../lib/calls/tts", () => ({ speaker: { stop: state.stop } }));
vi.mock("./space-switch", async (importOriginal) => ({
  ...(await importOriginal<typeof SpaceSwitch>()),
  remountShellForSpace: state.remount,
}));

/** What the other Space answers with: the bot being opened. */
const loaded = { bots: [{ id: "target" }] };

let root: Root;
let open: ReturnType<typeof useOpenSpaceChat>;
let pending: Array<() => void>;
let commits: Array<() => boolean>;
let navigationRevision: { current: number };
let overlayRevision: { current: number };
let navigate: ReturnType<typeof vi.fn>;
/** Whether the latest switch says it is still on its way, and how each switch ended. */
let live: () => boolean;
let ended: boolean[];
function beginSpaceSwitch(check: () => boolean) {
  live = check;
  return (leftSpace: boolean) => void ended.push(leftSpace);
}
const roster = { beginSpaceSwitch, shownSpaces: () => [] };

function Harness() {
  open = useOpenSpaceChat({
    bootstrapSpaceId: "old-space",
    userId: "user",
    navigate: navigate as NavigateFunction,
    navigationRevision,
    overlayRevision,
    closeMobileSidebar: () => {},
    roster,
  });
  return null;
}

async function ready(index = 0) {
  await act(async () => {
    pending[index]!();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState({ idx: 0 }, "", "/app/old");
  pending = [];
  commits = [];
  navigationRevision = { current: 0 };
  overlayRevision = { current: 0 };
  navigate = vi.fn();
  live = () => false;
  ended = [];
  state.prime.mockImplementation(
    () => new Promise((resolve) => pending.push(() => resolve(loaded))),
  );
  state.cached.mockReturnValue(undefined);
  state.call.mockReturnValue(null);
  state.leavingSession.mockReturnValue(false);
  state.select.mockReturnValue(true);
  state.remount.mockImplementation((commit: () => boolean) => commits.push(commit));
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

let shell: ReturnType<typeof useShellNavigation>;
function renderNavigation() {
  let redirect!: ReturnType<typeof useShellNavigation>["redirectKeepingOverlay"];
  function NavigationHarness() {
    const navigation = useShellNavigation();
    shell = navigation;
    redirect = navigation.redirectKeepingOverlay;
    open = useOpenSpaceChat({
      ...navigation,
      bootstrapSpaceId: "old-space",
      userId: "user",
      closeMobileSidebar: () => {},
      roster,
    });
    return null;
  }
  act(() =>
    root.render(
      <BrowserRouter>
        <NavigationHarness />
      </BrowserRouter>,
    ),
  );
  return redirect;
}

describe("creation during navigation", () => {
  it.each(["navigate", "popstate", "unmount", "pending switch"])(
    "respects %s before creation resolves",
    async (move) => {
      renderNavigation();
      state.create.mockResolvedValue({ id: "created" });
      const startFocusPrompt = vi.fn(async () => {});
      const creating = createBotInSpace(
        {
          name: "Example",
          color: "blue",
          ...(move === "popstate" || move === "unmount" ? { spaceId: "other" } : {}),
        },
        { bots: { create: state.create } } as unknown as RpcClient,
        {
          navigationRevision: shell.navigationRevision,
          openSpaceChat: open,
          openCreatedBot: (bot) => shell.navigate(`/app/${bot.id}`),
          startFocusPrompt,
          closeDialog: () => {},
          refreshBots: async () => {},
        },
      );
      act(() => {
        if (move === "pending switch") open("new-space", "/app/newer");
        if (move === "navigate") shell.navigate("/app/newer");
        if (move === "popstate") {
          window.history.replaceState({ idx: 1 }, "", "/app/newer");
          window.dispatchEvent(new PopStateEvent("popstate"));
        }
        if (move === "unmount") root.render(null);
      });
      await act(async () => {
        await creating;
      });
      if (move === "pending switch") {
        expect(window.location.pathname).toBe("/app/old");
        await ready();
        act(() => expect(commits[0]!()).toBe(true));
      } else {
        expect(state.prime).not.toHaveBeenCalled();
      }
      if (move !== "unmount") expect(window.location.pathname).toBe("/app/newer");
      expect(startFocusPrompt).not.toHaveBeenCalled();
    },
  );
});

describe("pending space switches", () => {
  it.each([
    { chat: "that can be drawn at once", thread: {}, path: "/app/target", complete: true },
    { chat: "that still has to load", thread: undefined, path: "/app/target", complete: false },
    { chat: "opened at a message", thread: {}, path: "/app/target?m=m1", complete: false },
  ])("holds the old screen only for a chat $chat", async ({ thread, path, complete }) => {
    state.firstFrame.mockReturnValue(thread);
    act(() => open("new-space", path));
    await ready();
    expect(state.remount).toHaveBeenCalledWith(expect.any(Function), complete);
    expect(state.seed).toHaveBeenCalledTimes(complete ? 1 : 0);
  });

  it("abandons a pending reload after a newer navigation", async () => {
    state.call.mockReturnValue({});
    state.select.mockReturnValue(false);
    await act(async () => {
      open("new-space", "/app/new");
      navigationRevision.current++;
    });
    expect(state.select).not.toHaveBeenCalled();
  });

  it("keeps one history entry when resolving a calendar return in another space", async () => {
    const path = "/app/target?meeting-calendar=1";
    window.history.replaceState({ idx: 1 }, "", path);
    renderNavigation();
    act(() => open("new-space", path));
    await ready();
    act(() => expect(commits[0]!()).toBe(true));
    expect(window.location.search).toBe("?meeting-calendar=1");
    expect(window.history.state.idx).toBe(1);
  });

  it("keeps a switch when an empty space automatically redirects to the same route", async () => {
    window.history.replaceState({ idx: 0 }, "", "/app");
    const redirect = renderNavigation();
    act(() => open("new-space", "/app/new"));
    act(() => redirect("/app"));
    await ready();
    expect(commits).toHaveLength(1);
    act(() => expect(commits[0]!()).toBe(true));
    expect(window.location.pathname).toBe("/app/new");
    expect(state.select).toHaveBeenCalledWith("new-space");
  });

  it("does not carry an overlay that was already open before switching", async () => {
    window.history.replaceState({ idx: 0 }, "", "/app/old?skills");
    act(() => open("new-space", "/app/new"));
    await ready();
    expect(commits[0]!()).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/app/new");
  });

  it("carries a Skills overlay opened while the transition waits", async () => {
    act(() => open("new-space", "/app/new"));
    await ready();
    overlayRevision.current++;
    window.history.replaceState({ idx: 0 }, "", "/app/old?skills");
    expect(commits[0]!()).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/app/new?skills");
  });

  it("does not carry an unrelated plan flag when an overlay changes", async () => {
    window.history.replaceState({ idx: 0 }, "", "/app/old?plans");
    act(() => open("new-space", "/app/new"));
    await ready();
    overlayRevision.current++;
    window.history.replaceState({ idx: 0 }, "", "/app/old?plans&skills");
    expect(commits[0]!()).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/app/new?skills");
  });

  it("does not reopen an overlay that was closed during the transition", async () => {
    act(() => open("new-space", "/app/new"));
    await ready();
    overlayRevision.current++;
    window.history.replaceState({ idx: 0 }, "", "/app/old?skills");
    overlayRevision.current++;
    window.history.replaceState({ idx: 0 }, "", "/app/old");
    expect(commits[0]!()).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/app/new");
  });

  it("abandons a switch after a newer navigation even on the same path", async () => {
    act(() => open("new-space", "/app/new"));
    await ready();
    navigationRevision.current++;
    expect(commits[0]!()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(state.select).not.toHaveBeenCalled();
  });

  it("reports a switch as on its way until it is abandoned, then ends it", async () => {
    act(() => open("new-space", "/app/new"));
    expect(live()).toBe(true);
    navigationRevision.current++;
    expect(live()).toBe(false);
    expect(ended).toEqual([]);
    await ready();
    expect(ended).toEqual([false]);
  });

  it("ends a switch that left for the other space", async () => {
    act(() => open("new-space", "/app/new"));
    await ready();
    await act(async () => expect(commits[0]!()).toBe(true));
    expect(ended).toEqual([true]);
  });

  it("ends a switch whose space could not be selected", async () => {
    state.select.mockReturnValue(false);
    act(() => open("new-space", "/app/new"));
    await ready();
    await act(async () => expect(commits[0]!()).toBe(false));
    expect(ended).toEqual([false]);
    expect(state.discard).toHaveBeenCalledOnce();
  });

  it("ends a switch whose commit throws", async () => {
    state.select.mockImplementation(() => {
      throw new Error("storage");
    });
    act(() => open("new-space", "/app/new"));
    await ready();
    await act(async () => expect(commits[0]).toThrow("storage"));
    expect(ended).toEqual([false]);
  });

  it("ends a switch whose space failed to load and could not be reloaded into", async () => {
    state.select.mockReturnValue(false);
    state.prime.mockReturnValue(Promise.reject(new Error("offline")));
    await act(async () => open("new-space", "/app/new"));
    expect(state.remount).not.toHaveBeenCalled();
    expect(state.select).toHaveBeenCalledWith("new-space");
    expect(ended).toEqual([false]);
  });

  it.each(["finishes loading", "fails to load"])(
    "selects no space when the other one %s after signing out began",
    async (outcome) => {
      if (outcome === "fails to load") {
        state.prime.mockReturnValue(Promise.reject(new Error("offline")));
      }
      act(() => open("new-space", "/app/new"));
      state.leavingSession.mockReturnValue(true);
      expect(live()).toBe(false);
      await act(async () => {
        pending[0]?.();
        await Promise.resolve();
      });
      expect(state.remount).not.toHaveBeenCalled();
      expect(state.select).not.toHaveBeenCalled();
      expect(ended).toEqual([false]);
    },
  );

  it("selects no space when a call's reload is reached after signing out began", async () => {
    state.call.mockReturnValue({});
    state.leavingSession.mockReturnValue(true);
    await act(async () => open("new-space", "/app/new"));
    expect(state.select).not.toHaveBeenCalled();
  });

  it("abandons a pending transition after browser history navigation", async () => {
    act(() => open("new-space", "/app/new"));
    await ready();
    act(() => window.dispatchEvent(new PopStateEvent("popstate")));
    expect(commits[0]!()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("abandons a switch when a newer history entry keeps the same pathname", async () => {
    act(() => open("new-space", "/app/new"));
    await ready();
    window.history.pushState({ idx: 1 }, "", "/app/old?panel=files");
    expect(commits[0]!()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(state.select).not.toHaveBeenCalled();
  });

  it("keeps the newer space request when an older bootstrap completes last", async () => {
    act(() => open("first-space", "/app/first"));
    act(() => open("second-space", "/app/second"));
    await ready(1);
    expect(commits[0]!()).toBe(true);
    await ready(0);
    expect(state.remount).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/app/second");
    expect(state.discard).toHaveBeenCalledOnce();
  });

  it("ignores a bootstrap that settles after the shell unmounts", async () => {
    act(() => open("new-space", "/app/new"));
    act(() => root.unmount());
    await ready();
    expect(state.remount).not.toHaveBeenCalled();
    expect(state.discard).toHaveBeenCalledOnce();
    root = createRoot(document.createElement("div"));
  });
});
