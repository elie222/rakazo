// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LogoAvatar } from "./logo-avatar.js";

it.each(["hidden", "reduced"])("keeps the static logo layer on reactivation while %s", (mode) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<LogoAvatar />));
    act(() => root.render(<LogoAvatar motion={false} />));
    const layer = container.querySelector("[data-logo-layer]");
    media.matches = mode === "reduced";
    hidden.mockReturnValue(mode === "hidden");
    act(() => root.render(<LogoAvatar activity="reading" />));
    expect(layer?.getAttribute("data-activity")).toBe("reading");
    expect(container.querySelector("[data-logo-layer]")).toBe(layer);
  } finally {
    act(() => root.unmount());
    hidden.mockRestore();
    vi.unstubAllGlobals();
  }
});
