// @vitest-environment ctrl-dom

import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShellOverlay } from "./shell-overlay-url";
import { useShellSettings } from "./use-shell-settings";

let root: Root;
let settings: ReturnType<typeof useShellSettings>;
const setOverlay = vi.fn<(overlay: ShellOverlay) => void>();
const openBotSettings = vi.fn<(botId: string) => void>();

function Probe({ overrides }: { overrides: string[] }) {
  settings = useShellSettings({
    approvalOverrides: () => Promise.resolve(overrides),
    openBotSettings,
    overlay: null,
    setOverlay,
    searchParams: new URLSearchParams(),
    setSearchParams: vi.fn(),
    spaces: [],
    currentSpaceId: "space-1",
    rosterRefreshed: true,
    refreshActiveThread: () => Promise.resolve(),
  });
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement("div"));
  setOverlay.mockClear();
});

afterEach(() => act(() => root.unmount()));

it("keeps one openApprovalSettings across renders and still reads the latest state", async () => {
  await act(() => root.render(<Probe overrides={[]} />));
  const first = settings.openApprovalSettings;
  await act(() => root.render(<Probe overrides={["confirmations"]} />));
  expect(settings.openApprovalSettings).toBe(first);

  await act(async () => first());
  expect(setOverlay).toHaveBeenCalledWith({
    kind: "settings",
    section: "space",
    spaceId: "space-1",
  });
});

it("opens one bot's settings for a card its own rule asked for", async () => {
  await act(() => root.render(<Probe overrides={[]} />));
  await act(async () => settings.openApprovalSettings("bot-1"));
  expect(openBotSettings).toHaveBeenCalledWith("bot-1");
  expect(setOverlay).not.toHaveBeenCalled();
});

it("keeps a settings link missing from cache until the roster refreshes", async () => {
  const space = (id: string) => ({
    id,
    name: id,
    inboxOrganization: { id, name: id },
    isDefault: false,
    hasContent: false,
    bots: [],
    groups: [],
    botSections: [],
    externalConversations: [],
  });
  const home = space("home");
  const work = space("work");
  function LinkedSettings({ refreshed }: { refreshed: boolean }) {
    settings = useShellSettings({
      approvalOverrides: async () => [],
      openBotSettings,
      overlay: { kind: "settings", section: "general", spaceId: work.id },
      setOverlay,
      searchParams: new URLSearchParams(),
      setSearchParams: vi.fn(),
      spaces: refreshed ? [home, work] : [home],
      currentSpaceId: home.id,
      rosterRefreshed: refreshed,
      refreshActiveThread: async () => undefined,
    });
    return null;
  }

  await act(() => root.render(<LinkedSettings refreshed={false} />));
  expect(settings.settingsSpace).toBeNull();
  expect(setOverlay).not.toHaveBeenCalled();
  await act(() => root.render(<LinkedSettings refreshed />));
  expect(settings.settingsSpace).toBe(work);
  expect(setOverlay).not.toHaveBeenCalled();
});
