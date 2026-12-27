// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const renderer = import.meta.dirname;

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(document, "exitFullscreen");
});

it("says how to leave fullscreen each time, and leaves it for a link", async () => {
  vi.useFakeTimers();
  const html = readFileSync(path.join(renderer, "page-app-shell.html"), "utf8");
  document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
  const hint = document.getElementById("exit-hint")!;
  Object.assign(hint, { showPopover: vi.fn(), hidePopover: vi.fn() });
  const message = vi.fn(async () => null);
  const screen = { frame: "about:blank", title: "Game", gestureKey: "k", exitHint: "Press Esc" };
  const bridge = { onScreen() {}, onSource() {}, ready: async () => screen, message };
  const exitFullscreen = vi.fn(async () => undefined);
  Object.defineProperty(document, "exitFullscreen", { value: exitFullscreen, configurable: true });
  Object.defineProperty(navigator, "userActivation", {
    value: { isActive: true },
    configurable: true,
  });
  Object.assign(window, { rakazoPageApp: bridge });
  new Function(readFileSync(path.join(renderer, "page-app-shell.js"), "utf8"))();
  await vi.advanceTimersByTimeAsync(0);
  const frame = document.querySelector("iframe")!;
  const fill = (element: Element | null) => {
    Object.defineProperty(document, "fullscreenElement", { value: element, configurable: true });
    document.dispatchEvent(new Event("fullscreenchange"));
  };

  fill(frame);
  expect(hint.textContent).toBe("Press Esc");
  vi.advanceTimersByTime(4_000);
  fill(null);
  expect(hint.textContent).toBe("");
  fill(frame);
  vi.advanceTimersByTime(4_000);
  expect(hint.textContent).toBe("Press Esc");
  vi.advanceTimersByTime(1_000);
  expect(hint.textContent).toBe("");

  const send = (data: object) =>
    window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));
  const link = { type: "rakazo-page:open-link", url: "https://example.com" };
  // A link the person did not click changes nothing.
  send(link);
  expect(exitFullscreen).not.toHaveBeenCalled();
  send({ type: "rakazo-page:gesture", key: "k" });
  send(link);
  expect(exitFullscreen).toHaveBeenCalledOnce();
});
