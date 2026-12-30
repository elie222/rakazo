// @vitest-environment ctrl-dom

import type { RakazoDesktop } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WindowChrome } from "./WindowChrome";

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
  vi.unstubAllGlobals();
});

it("renders nothing in a browser", () => {
  act(() => root.render(<WindowChrome />));
  expect(host.childNodes).toHaveLength(0);
});

it.each(["win32", "linux"])("renders nothing with a native %s frame", (platform) => {
  window.rakazoDesktop = { platform, nativeWindowFrame: true } as RakazoDesktop;
  act(() => root.render(<WindowChrome />));
  expect(host.childNodes).toHaveLength(0);
});

it("reserves 72px for the macOS traffic lights and forwards the class name", () => {
  window.rakazoDesktop = { platform: "darwin" } as RakazoDesktop;
  act(() => root.render(<WindowChrome className="md:hidden" />));
  const spacer = host.querySelector<HTMLDivElement>('div.app-drag[aria-hidden="true"]');
  expect(spacer?.style.width).toBe("72px");
  expect(spacer?.classList).toContain("md:hidden");
});

it("omits the inline width for macOS when rendered inside the narrow rail", () => {
  window.rakazoDesktop = { platform: "darwin" } as RakazoDesktop;
  act(() => root.render(<WindowChrome className="mb-2" inRail />));
  const spacer = host.querySelector<HTMLDivElement>('div.app-drag[aria-hidden="true"]');
  expect(spacer?.style.width).toBe("");
  expect(spacer?.classList).toContain("mb-2");
});

it("reserves only the macOS traffic light overflow beside the narrow rail from md up", () => {
  window.rakazoDesktop = { platform: "darwin" } as RakazoDesktop;
  act(() => root.render(<WindowChrome besideRail />));
  const spacers = [...host.querySelectorAll<HTMLDivElement>('div.app-drag[aria-hidden="true"]')];
  expect(spacers).toHaveLength(2);
  expect(spacers[0]?.style.width).toBe("72px");
  expect(spacers[0]?.classList).toContain("md:hidden");
  expect(spacers[1]?.style.width).toBe("12px");
  expect(spacers[1]?.classList).toContain("md:block");
});

it.each(["win32", "linux"])("renders three controls on frameless %s", (platform) => {
  window.rakazoDesktop = { platform } as RakazoDesktop;
  act(() => root.render(<WindowChrome />));
  const buttons = [...host.querySelectorAll("button")];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Close",
    "Minimize",
    "Fullscreen",
  ]);
});
