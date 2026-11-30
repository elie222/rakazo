// @vitest-environment jsdom

import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileBotSection } from "../api/mobile-types";
import { useInbox } from "./use-inbox";

const session = vi.hoisted(() => ({ space: "space-a", server: ["s1", "s2", "s3"] }));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
}));
vi.mock("expo-router", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../api/api", () => ({
  currentApiBase: () => "",
  rpc: vi.fn(),
  selectedSpaceId: () => session.space,
}));
vi.mock("../api/api-server", () => ({ selectInitialSpace: async () => true }));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../api/user-error", () => ({
  errorText: (_error: unknown, fallback: string) => fallback,
  loadFailureKind: () => "other",
}));
vi.mock("../billing/billing", () => ({ isPaywallShown: () => false }));
vi.mock("../billing/referral", () => ({ forgetReferrals: vi.fn(), rememberReferral: vi.fn() }));
vi.mock("../i18n/device-timezone", () => ({ checkDeviceTimezone: async () => {} }));
vi.mock("../i18n/i18n", () => ({ getActiveUiLocale: () => "en" }));
vi.mock("../notifications/app-badge", () => ({ appBadgeGeneration: () => 1 }));
vi.mock("../spaces/organizations", () => ({ ensureOrganizations: async () => {} }));
vi.mock("./first-bot", () => ({ askFirstBot: vi.fn(), needsFirstBot: () => false }));
vi.mock("./saved-chats", () => ({ saveInbox: vi.fn() }));

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
});
beforeEach(() => {
  session.space = "space-a";
  session.server = ["s1", "s2", "s3"];
  vi.mocked(rpc).mockImplementation((async (proc: string) =>
    proc === "spaces/list"
      ? {
          current: {
            id: "space-a",
            bots: [],
            groups: [],
            botSections: session.server.map((id) => ({ id })),
          },
          spaces: [],
        }
      : { userId: "u", spaceId: "space-a", billingEnabled: false }) as typeof rpc);
});

async function mounted() {
  let inbox: ReturnType<typeof useInbox> | undefined;
  function Harness() {
    inbox = useInbox({ current: { busy: false, recoveryId: null } });
    return null;
  }
  root = createRoot(document.createElement("div"));
  root.render(<Harness />);
  await vi.waitFor(() => expect(inbox).toBeDefined());
  return () => inbox!;
}
const sectionIds = (sections: MobileBotSection[]) => sections.map((section) => section.id);

const order = (...ids: string[]) => ids.map((id) => ({ id })) as MobileBotSection[];

it("shows the order being saved when a roster signal reloads the space, then the server's", async () => {
  const inbox = await mounted();
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s1", "s2", "s3"]));
  act(() => {
    inbox().setBotSections(order("s2", "s1", "s3"));
    inbox().trackSectionSave("space-a", {
      before: order("s1", "s2", "s3"),
      next: order("s2", "s1", "s3"),
    });
  });
  // The server still has the older order: the signal for this client's own save.
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s2", "s1", "s3"]));
  act(() => inbox().trackSectionSave("space-a", null));
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s1", "s2", "s3"]));
});

it("still reloads the sections of a space that has no save on its way", async () => {
  const inbox = await mounted();
  act(() => inbox().trackSectionSave("space-b", { before: order("s1"), next: order("s1") }));
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s1", "s2", "s3"]));
});

it("lists the spaces whose section save is on its way, also while another space is shown", async () => {
  const inbox = await mounted();
  const save = { before: order("s1", "s2"), next: order("s2", "s1") };
  act(() => inbox().trackSectionSave("space-b", save));
  expect([...inbox().savingSpaces]).toEqual(["space-b"]);
  expect(inbox().sectionSaves.current.get("space-b")).toBe(save);
  act(() => inbox().trackSectionSave("space-b", null));
  expect(inbox().savingSpaces.size).toBe(0);
  expect(inbox().sectionSaves.current.size).toBe(0);
});
