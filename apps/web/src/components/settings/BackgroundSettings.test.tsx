// @vitest-environment ctrl-dom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RakazoDesktop } from "../../lib/platform/desktop";
import { createQueryRoot } from "../../lib/query/query-root.test-support";
import { BackgroundSettings } from "./BackgroundSettings";

let root: ReturnType<typeof createQueryRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createQueryRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete window.rakazoDesktop;
  vi.unstubAllGlobals();
});

const switches = () =>
  [...container.querySelectorAll("[role=switch]")].map((each) => each.getAttribute("aria-checked"));

it("shows nothing in an app that does not offer it", async () => {
  window.rakazoDesktop = { platform: "win32" } as RakazoDesktop;
  await act(async () => root.render(<BackgroundSettings />));
  expect(container.innerHTML).toBe("");
});

it("saves one choice at a time and leaves out Start with Windows when it is not offered", async () => {
  const set = vi.fn(async (setting: string, on: boolean) => ({
    minimizeToTray: false,
    closeToTray: false,
    [setting]: on,
  }));
  window.rakazoDesktop = {
    background: { get: async () => ({ minimizeToTray: false, closeToTray: false }), set },
  } as unknown as RakazoDesktop;
  await act(async () => root.render(<BackgroundSettings />));
  await vi.waitFor(() => expect(switches()).toEqual(["false", "false"]));

  await act(async () => container.querySelectorAll<HTMLElement>("[role=switch]")[1]!.click());
  expect(set).toHaveBeenCalledWith("closeToTray", true);
  await vi.waitFor(() => expect(switches()).toEqual(["false", "true"]));
});

it("shows all three when offered and puts a refused choice back", async () => {
  const off = { startWithWindows: false, minimizeToTray: false, closeToTray: false };
  const set = vi.fn(async () => null);
  window.rakazoDesktop = { background: { get: async () => off, set } } as unknown as RakazoDesktop;
  await act(async () => root.render(<BackgroundSettings />));
  await vi.waitFor(() => expect(switches()).toEqual(["false", "false", "false"]));

  await act(async () => container.querySelector<HTMLElement>("[role=switch]")!.click());
  expect(set).toHaveBeenCalledWith("startWithWindows", true);
  await vi.waitFor(() => expect(switches()).toEqual(["false", "false", "false"]));
});
