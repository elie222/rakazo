// @vitest-environment ctrl-dom

import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PublicPageShell } from "./PublicPageShell";

const copy = vi.hoisted(() => ({ failed: false }));
vi.mock("../../lib/copy-text", () => ({ useCopyText: () => [false, () => {}, copy.failed] }));
vi.mock("./PageFrame", () => ({
  PageFrame: ({ onHeight }: { onHeight: (height: number) => void }) => {
    useEffect(() => onHeight(2100), [onHeight]);
    return <div data-testid="page-document" />;
  },
}));

afterEach(() => {
  copy.failed = false;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each([false, true])(
  "keeps shared-page scrolling separate from chrome (copy failure: %s)",
  async (failed) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    copy.failed = failed;
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(<PublicPageShell title="Guide" document="<h2>Details</h2>" />),
    );
    const frame = document.querySelector('[data-testid="page-document"]')!;
    const scroll = frame.closest(".overflow-auto");
    expect(scroll).not.toBeNull();
    expect(scroll?.contains(document.querySelector("header"))).toBe(false);
    expect((frame.parentElement as HTMLElement).style.height).toBe("2100px");
    if (failed) {
      const fallback = document.querySelector('input[aria-label="Page link"]');
      expect(fallback).not.toBeNull();
      expect(scroll?.contains(fallback)).toBe(false);
    }
    await act(async () => root.unmount());
  },
);
