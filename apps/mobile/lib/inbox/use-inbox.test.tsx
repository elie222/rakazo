// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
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

it("keeps the order of a space whose section order is being saved when a roster signal reloads it", async () => {
  const inbox = await mounted();
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s1", "s2", "s3"]));
  inbox().setBotSections(["s2", "s1", "s3"].map((id) => ({ id })) as MobileBotSection[]);
  inbox().sectionSaves.current.add("space-a");
  // The server still has the older order: the signal for this client's own first save.
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s2", "s1", "s3"]));
  inbox().sectionSaves.current.delete("space-a");
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s1", "s2", "s3"]));
});

it("still reloads the sections of a space that has no save on its way", async () => {
  const inbox = await mounted();
  inbox().sectionSaves.current.add("space-b");
  await inbox().loadBots();
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s1", "s2", "s3"]));
});

it("does not apply a read that began before a move, even when the reload after the saves was skipped", async () => {
  const inbox = await mounted();
  const held = deferred<void>();
  vi.mocked(rpc).mockImplementation((async (proc: string) => {
    if (proc === "spaces/list") {
      const sections = session.server.map((id) => ({ id }));
      // The read answers with what the server had when it started, after the held wait.
      await held.promise;
      return {
        current: { id: "space-a", bots: [], groups: [], botSections: sections },
        spaces: [],
      };
    }
    return { userId: "u", spaceId: "space-a", billingEnabled: false };
  }) as typeof rpc);
  const reading = inbox().loadBots();
  // A move is made and saved while that read is on its way; no read follows it.
  inbox().sectionTruth.current.moves += 1;
  inbox().setBotSections(["s2", "s1", "s3"].map((id) => ({ id })) as MobileBotSection[]);
  held.resolve();
  await reading;
  await vi.waitFor(() => expect(sectionIds(inbox().botSections)).toEqual(["s2", "s1", "s3"]));
});
