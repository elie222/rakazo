import { expect, it, vi } from "vitest";
import { invalidateHomeBotsForSpace, publishHomeBots } from "./publish-home-bots";

const setHomeBots = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => ({ setHomeBots }) }));
vi.mock("../api/session", () => ({ sessionOnlyInMemory: () => false }));

it("keeps the roster within an organization but clears it immediately on entering a guest chat", () => {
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
