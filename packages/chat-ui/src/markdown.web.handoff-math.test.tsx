// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatMarkdown, DeferredMarkdownContext } from "./markdown.web";

it("keeps Find waiting for a closed handoff's first formula until MathML is searchable", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <DeferredMarkdownContext value={true}>
          <ChatMarkdown>{String.raw`$\beta$`}</ChatMarkdown>
        </DeferredMarkdownContext>,
      );
    });
    expect(container.querySelector("[data-search-pending]")).not.toBeNull();
    expect(container.textContent).not.toContain("beta");
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector("[data-search-pending]")).toBeNull();
    expect(container.querySelector("math mi")?.textContent).toBe("β");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
