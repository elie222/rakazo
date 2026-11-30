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
const section = (id: string) => ({ id, name: id }) as BotSection;
const ids = (list: ReadonlyArray<{ id: string }>) => list.map((item) => item.id);

let root: Root;
let roster: SpaceRoster;
/** What the server holds now; a re-read answers with it. */
let serverBots: string[];
let serverSections: string[];
let botSave: ReturnType<typeof deferred<void>>;
let sectionSave: ReturnType<typeof deferred<void>>;
let rpc: ReturnType<typeof createSpaceRpc>;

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
  botSave = deferred<void>();
  sectionSave = deferred<void>();
  rpc = {
    spaces: {
      list: async () => ({
        current: {
          bots: serverBots.map(bot),
          groups: [],
          botSections: serverSections.map(section),
        },
        spaces: [],
      }),
    },
    bots: { listArchived: async () => [], reorder: () => botSave.promise },
    groups: { listArchived: async () => [] },
    botSections: { reorder: () => sectionSave.promise },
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
    await act(async () => botSave.reject(new Error("refused")));
    expect(ids(roster.botSections)).toEqual(["z", "x", "y"]);
    expect(ids(roster.bots)).toEqual(["a", "b", "c"]);
  });

  it("leaves the bot order the user just made", async () => {
    act(() => roster.reorderRosterBot("c", "a", ["a", "b", "c"]));
    expect(ids(roster.bots)).toEqual(["c", "a", "b"]);
    act(() => roster.reorderRosterSection("z", "x"));
    await act(async () => sectionSave.reject(new Error("refused")));
    expect(ids(roster.bots)).toEqual(["c", "a", "b"]);
    expect(ids(roster.botSections)).toEqual(["x", "y", "z"]);
  });
});
