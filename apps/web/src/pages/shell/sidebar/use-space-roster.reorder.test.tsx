// @vitest-environment jsdom

import type { AppBootstrap, Bot, BotSection } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import type { SpaceRoster } from "./use-space-roster";
import { useSpaceRoster } from "./use-space-roster";

vi.mock("../../../lib/bootstrap", () => ({
  takeInitialBootstrap: async () => undefined,
  applyAccountCapabilities: () => {},
  primeSpaceBootstrap: () => Promise.resolve(undefined),
  discardPrimedBootstrap: () => {},
}));
vi.mock("../../../lib/calls/call-session", () => ({
  getSnapshot: () => null,
  isLeavingSession: () => false,
}));
vi.mock("../../../lib/spaces/organizations", () => ({ leaveOrganization: async () => {} }));
vi.mock("../../../lib/query/query", () => ({
  queryClient: { getQueryData: () => undefined, setQueryData: () => {} },
  spaceSeedKey: () => [],
  lastChatKey: () => [],
  seedOnLeave: () => undefined,
}));
vi.mock("../../../lib/query/rpc", () => ({
  selectedSpaceId: () => "personal",
  selectSpace: () => true,
}));
vi.mock("../../../lib/calls/tts", () => ({ speaker: { stop: () => {} } }));
vi.mock("../../../lib/query/user-error", () => ({ errorText: () => "" }));

const bot = (id: string) => ({ id, spaceId: "personal" }) as Bot;
const section = (id: string) => ({ id, name: serverNames[id] ?? id }) as BotSection;
const ids = (list: ReadonlyArray<{ id: string }>) => list.map((item) => item.id);

let root: Root;
let roster: SpaceRoster;
/** What the server holds now; a re-read answers with it. */
let serverBots: string[];
let serverSections: string[];
/** The saves the client has sent, oldest first; each waits for the test to settle it. */
let botSaves: Array<ReturnType<typeof deferred<void>>>;
let sectionSaves: Array<ReturnType<typeof deferred<void>>>;
/** Names the server has for sections that were renamed elsewhere. */
let serverNames: Record<string, string>;
/** While set, roster reads wait for it. */
let readGate: Promise<void> | undefined;
let rpc: ReturnType<typeof createSpaceRpc>;

function queued(saves: Array<ReturnType<typeof deferred<void>>>) {
  const save = deferred<void>();
  saves.push(save);
  return save.promise;
}

function Probe() {
  const navigate = vi.fn();
  roster = useSpaceRoster({
    rpc,
    seed: {
      me: { spaceId: "personal", timezone: "UTC" },
      bots: ["a", "b", "c"].map(bot),
      groups: [],
      botSections: ["x", "y", "z"].map(section),
      archivedBots: [],
      archivedGroups: [],
      spaces: [],
      routines: [],
    } as unknown as AppBootstrap,
    navigate,
    redirectKeepingOverlay: vi.fn(),
  });
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  serverBots = ["a", "b", "c"];
  serverSections = ["x", "y", "z"];
  botSaves = [];
  sectionSaves = [];
  serverNames = {};
  readGate = undefined;
  rpc = {
    spaces: {
      list: async () => {
        if (readGate) await readGate;
        return {
          current: {
            bots: serverBots.map(bot),
            groups: [],
            botSections: serverSections.map(section),
          },
          spaces: [],
        };
      },
    },
    bots: { listArchived: async () => [], reorder: () => queued(botSaves) },
    groups: { listArchived: async () => [] },
    botSections: { reorder: () => queued(sectionSaves) },
    me: async () => ({ spaceId: "personal", timezone: "UTC" }),
  } as unknown as typeof rpc;
  window.history.replaceState({ idx: 0 }, "", "/app");
  root = createRoot(document.createElement("div"));
  return act(async () =>
    root.render(
      <BrowserRouter useTransitions={false}>
        <Probe />
      </BrowserRouter>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("a refused save of one order, while the other order is being saved", () => {
  it("leaves the section order the user just made", async () => {
    act(() => roster.reorderRosterSection("z", "x"));
    expect(ids(roster.botSections)).toEqual(["z", "x", "y"]);
    act(() => roster.reorderRosterBot("c", "a", ["a", "b", "c"]));
    await act(async () => botSaves[0]!.reject(new Error("refused")));
    expect(ids(roster.botSections)).toEqual(["z", "x", "y"]);
    expect(ids(roster.bots)).toEqual(["a", "b", "c"]);
  });

  it("leaves the bot order the user just made", async () => {
    act(() => roster.reorderRosterBot("c", "a", ["a", "b", "c"]));
    expect(ids(roster.bots)).toEqual(["c", "a", "b"]);
    act(() => roster.reorderRosterSection("z", "x"));
    await act(async () => sectionSaves[0]!.reject(new Error("refused")));
    expect(ids(roster.bots)).toEqual(["c", "a", "b"]);
    expect(ids(roster.botSections)).toEqual(["x", "y", "z"]);
  });
});

/** Holds roster reads until the returned function is called. */
function holdReads() {
  const gate = deferred<void>();
  readGate = gate.promise;
  return () => {
    readGate = undefined;
    gate.resolve();
  };
}
const names = (list: ReadonlyArray<{ name: string }>) => list.map((item) => item.name);

describe("what the sections show once their saves are over", () => {
  it("shows the server's order when a refresh starts while the refused order is being put back", async () => {
    serverSections = ["y", "x", "z"];
    act(() => roster.reorderRosterSection("z", "x"));
    const release = holdReads();
    await act(async () => sectionSaves[0]!.reject(new Error("refused")));
    // The re-read that follows the refusal is on its way; another refresh starts and supersedes it.
    let ordinary!: Promise<void>;
    act(() => {
      ordinary = roster.refreshBots();
    });
    await act(async () => {
      release();
      await ordinary;
    });
    expect(ids(roster.botSections)).toEqual(["y", "x", "z"]);
  });

  it("shows a section renamed elsewhere during a save that succeeded", async () => {
    act(() => roster.reorderRosterSection("z", "x"));
    serverNames = { x: "Renamed" };
    serverSections = ["z", "x", "y"];
    // A roster signal's re-read arrives while the save is on its way: it leaves sections alone.
    await act(async () => roster.refreshBots());
    expect(names(roster.botSections)).toEqual(["z", "x", "y"]);
    await act(async () => sectionSaves[0]!.resolve());
    expect(names(roster.botSections)).toEqual(["z", "Renamed", "y"]);
  });

  it("does not undo a move made while the re-read after a refusal is on its way", async () => {
    act(() => roster.reorderRosterSection("z", "x"));
    const release = holdReads();
    await act(async () => sectionSaves[0]!.reject(new Error("refused")));
    expect(ids(roster.botSections)).toEqual(["x", "y", "z"]);
    act(() => roster.reorderRosterSection("y", "x"));
    await act(async () => release());
    expect(ids(roster.botSections)).toEqual(["y", "x", "z"]);
    // The save persists, and the read after it agrees.
    serverSections = ["y", "x", "z"];
    await act(async () => sectionSaves[1]!.resolve());
    expect(ids(roster.botSections)).toEqual(["y", "x", "z"]);
  });

  it("puts the confirmed order back at once when the re-read after a refusal fails too", async () => {
    act(() => roster.reorderRosterSection("z", "x"));
    readGate = Promise.reject(new Error("offline"));
    readGate.catch(() => {});
    await act(async () => sectionSaves[0]!.reject(new Error("refused")));
    expect(ids(roster.botSections)).toEqual(["x", "y", "z"]);
  });
});
