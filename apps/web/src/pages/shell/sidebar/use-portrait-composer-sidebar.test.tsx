// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePortraitComposerSidebar } from "./use-portrait-composer-sidebar";

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let latest: ReturnType<typeof usePortraitComposerSidebar>;

function Harness({ chatKey = null }: { chatKey?: string | null }) {
  const [collapsed, setCollapsed] = useState(false);
  latest = usePortraitComposerSidebar(true, collapsed, setCollapsed, chatKey);
  return null;
}

function composerField() {
  const field = document.createElement("textarea");
  field.name = "chat-message";
  document.body.append(field);
  return field;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia = vi.fn((query: string) =>
    Object.assign(new EventTarget(), {
      matches: query.includes("orientation: portrait"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  ) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<Harness />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("hides the sidebar while the portrait composer is focused, and shows it again on blur", async () => {
  const field = composerField();
  await act(async () => field.focus());
  expect(latest.hidden).toBe(true);

  await act(async () => field.blur());
  expect(latest.hidden).toBe(false);
});

it("shows the sidebar again when history replaces a focused composer without focusout", async () => {
  const field = composerField();
  await act(async () => field.focus());
  expect(latest.hidden).toBe(true);

  // Chromium drops a focused node without focusout; the next chat's box is not focused.
  let focusout = 0;
  const onFocusOut = () => {
    focusout += 1;
  };
  document.addEventListener("focusout", onFocusOut);
  field.remove();
  document.removeEventListener("focusout", onFocusOut);
  await act(async () => root.render(<Harness />));
  expect(focusout).toBe(0);
  expect(document.activeElement === field).toBe(false);
  expect(latest.hidden).toBe(false);
});

it("hides the sidebar after a bot is selected in portrait, and keeps it in landscape", async () => {
  await act(async () => root.render(<Harness chatKey="bot:helper" />));
  expect(latest.hidden).toBe(true);

  await act(async () => latest.reveal());
  expect(latest.hidden).toBe(false);

  await act(async () => root.render(<Harness chatKey="bot:other" />));
  expect(latest.hidden).toBe(true);

  window.matchMedia = vi.fn((query: string) =>
    Object.assign(new EventTarget(), {
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  ) as unknown as typeof window.matchMedia;
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(<Harness chatKey="bot:other" />));
  expect(latest.hidden).toBe(false);
});
