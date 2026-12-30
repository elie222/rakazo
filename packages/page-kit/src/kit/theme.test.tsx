// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useTheme } from "./theme.js";

it("returns to dark after the last theme reader unmounts during print", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  function Reader() {
    return <span>{useTheme().kind}</span>;
  }
  try {
    act(() => root.render(<Reader />));
    expect(host.textContent).toBe("dark");
    act(() => {
      window.dispatchEvent(new Event("beforeprint"));
    });
    expect(host.textContent).toBe("light");
    act(() => root.render(null));
    window.dispatchEvent(new Event("afterprint"));
    act(() => root.render(<Reader />));
    expect(host.textContent).toBe("dark");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
