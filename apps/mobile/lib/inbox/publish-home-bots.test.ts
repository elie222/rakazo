import { expect, it, vi } from "vitest";
import {
  invalidateHomeBotsForSpace,
  publishHomeBots,
  selectWidgetSpace,
} from "./publish-home-bots";

const setHomeBots = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({ rpc: vi.fn(), selectSpace: vi.fn() }));
vi.mock("../api/api", () => ({
  currentSpaceSelectionGeneration: () => 1,
  currentApiBase: () => "https://example.test",
  captureApiRequestContext: async () => ({ sessionGeneration: 1, apiBase: "https://example.test" }),
  rpc: state.rpc,
}));
vi.mock("../api/api-server", () => ({ selectSpace: state.selectSpace }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => ({ setHomeBots }) }));
vi.mock("../api/session", () => ({
  sessionOnlyInMemory: () => false,
  currentSessionGeneration: () => 1,
}));

it("keeps the roster within an organization but clears it immediately on entering a guest chat", () => {
  setHomeBots.mockClear();
  const current = {
    id: "work",
    name: "Work",
    bots: [],
    groups: [],
    botSections: [],
    externalConversations: [],
    isDefault: false,
    hasContent: false,
    inHomeOrganization: true,
  };
  const spaces = [
    current,
    { ...current, id: "team" },
    { ...current, id: "guest", inHomeOrganization: false },
  ];
  publishHomeBots({ current, spaces, firstBotDue: false });
  invalidateHomeBotsForSpace("team");
  expect(setHomeBots).toHaveBeenCalledTimes(1);
  invalidateHomeBotsForSpace("guest");
  expect(setHomeBots).toHaveBeenLastCalledWith(null);
});

it("refreshes the roster before a cold widget switch and rejects revoked targets", async () => {
  const current = { id: "work", bots: [] };
  const team = {
    id: "team",
    inHomeOrganization: true,
    bots: [{ id: "planner", name: "Planner", color: "#abc", status: "idle" }],
  };
  state.rpc
    .mockResolvedValueOnce({ current, spaces: [team] })
    .mockResolvedValueOnce({ current, spaces: [] });
  state.selectSpace.mockImplementation(async (id: string) => {
    invalidateHomeBotsForSpace(id);
    return true;
  });
  publishHomeBots(null);
  const signal = new AbortController().signal;
  expect(await selectWidgetSpace("team", "planner", signal)).toBe(true);
  expect(setHomeBots).toHaveBeenLastCalledWith(expect.stringContaining("Planner"));
  expect(await selectWidgetSpace("team", "planner", signal)).toBe(false);
  expect(state.selectSpace).toHaveBeenCalledTimes(1);
});
