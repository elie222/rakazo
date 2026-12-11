// @vitest-environment jsdom

import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShellOverlay } from "./shell-overlay-url";
import { useShellSettings } from "./use-shell-settings";

let root: Root;
let settings: ReturnType<typeof useShellSettings>;
const setOverlay = vi.fn<(overlay: ShellOverlay) => void>();

function Probe({ overrides }: { overrides: string[] }) {
  settings = useShellSettings({
    approvalOverrides: () => Promise.resolve(overrides),
    overlay: null,
    setOverlay,
    searchParams: new URLSearchParams(),
    setSearchParams: vi.fn(),
    spaces: [],
    currentSpaceId: "space-1",
    initialBotsLoaded: true,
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
