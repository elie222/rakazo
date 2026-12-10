// @vitest-environment jsdom

import type { RakazoDesktop } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarHeader } from "./sidebar-header";

vi.mock("../../../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

let railShown = false;
vi.mock("../app-rail", () => ({ useAppRail: () => railShown }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete window.rakazoDesktop;
  railShown = false;
  vi.unstubAllGlobals();
});

const noop = () => undefined;

function renderHeader(mini = false) {
  act(() =>
    root.render(
      <SidebarHeader
        mini={mini}
        createMenuOpen={false}
        setCreateMenuOpen={noop}
        activityMode={false}
        toggleActivityMode={noop}
        setBotsSidebarCollapsedPref={noop}
        bots={[]}
        setMobileSidebarOpen={noop}
        setPanel={noop}
        navigate={noop}
        setNewSpaceOpen={noop}
        openAgentImport={noop}
        setCreateBotOpen={noop}
      />,
    ),
  );
  return host.firstElementChild!;
}

it.each([
  ["in a browser", undefined],
  ["with a native Windows frame", { platform: "win32", nativeWindowFrame: true } as RakazoDesktop],
] as const)("uses the compact header %s", (_surface, desktop) => {
  window.rakazoDesktop = desktop;
  const header = renderHeader();
  const leadingActions = header.firstElementChild!;
  expect(leadingActions.children).toHaveLength(1);
  expect(leadingActions.firstElementChild?.getAttribute("aria-label")).toBe("Minimize bots");

  const miniHeader = renderHeader(true);
  expect(miniHeader.classList).toContain("pt-0.5");
  expect(miniHeader.classList).not.toContain("pt-5");
});

it("clears the macOS traffic lights with the rail disabled", () => {
  window.rakazoDesktop = { platform: "darwin" } as RakazoDesktop;
  const header = renderHeader();
  const spacer = header.querySelector<HTMLDivElement>('div.app-drag[aria-hidden="true"]');
  expect(spacer?.style.width).toBe("72px");

  expect(renderHeader(true).classList).toContain("pt-5");
});

it("shows frameless Linux controls with the rail disabled", () => {
  window.rakazoDesktop = { platform: "linux" } as RakazoDesktop;
  const header = renderHeader();
  const chrome = header.querySelector("div.app-drag");
  const buttons = [...(chrome?.querySelectorAll("button") ?? [])];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Close",
    "Minimize",
    "Fullscreen",
  ]);

  expect(renderHeader(true).classList).toContain("pt-5");
});

it("keeps the collapsed toggle below the macOS traffic lights beside the rail", () => {
  window.rakazoDesktop = { platform: "darwin" } as RakazoDesktop;
  railShown = true;
  expect(renderHeader(true).classList).toContain("pt-10");
});
