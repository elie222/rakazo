// @vitest-environment ctrl-dom
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PdfViewer } from "./PdfViewer";

it("never commits the previous PDF when switching between cached versions", () => {
  let next = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL() {
        return `blob:version-${++next}`;
      }
      static override revokeObjectURL() {}
    },
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const commits: (string | undefined)[] = [];
  function show(bytes: Uint8Array) {
    act(() =>
      root.render(
        <Profiler id="pdf" onRender={() => commits.push(container.querySelector("iframe")?.src)}>
          <PdfViewer bytes={bytes} title="preview.pdf" />
        </Profiler>,
      ),
    );
  }
  try {
    show(new Uint8Array([1]));
    const previous = container.querySelector("iframe")?.src;
    expect(previous).toBeTruthy();
    commits.length = 0;
    show(new Uint8Array([2]));
    expect(commits).not.toContain(previous);
    expect(container.querySelector("iframe")?.src).toBeTruthy();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
