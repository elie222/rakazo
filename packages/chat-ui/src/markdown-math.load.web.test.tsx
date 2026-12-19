// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MarkdownMath } from "./markdown-math.web";

it("renders an earlier formula when another formula recovers the failed import", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const first = <MarkdownMath tex="x" source="$x$" display={false} deferred />;
  // Fail only the chunk request. Recovery must render with real KaTeX.
  vi.doMock("katex", () => {
    throw new Error("Chunk unavailable");
  });
  try {
    act(() => root.render(first));
    await act(() => vi.dynamicImportSettled());
    expect(container.textContent).toBe("$x$");
    expect(container.querySelector("[data-search-pending]")).toBeNull();

    vi.doUnmock("katex");
    act(() =>
      root.render(
        <>
          {first}
          <MarkdownMath tex="y" source="$y$" display={false} deferred={false} />
        </>,
      ),
    );
    await act(() => vi.dynamicImportSettled());
    expect(Array.from(container.querySelectorAll("math mi"), (node) => node.textContent)).toEqual([
      "x",
      "y",
    ]);
  } finally {
    vi.doUnmock("katex");
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
