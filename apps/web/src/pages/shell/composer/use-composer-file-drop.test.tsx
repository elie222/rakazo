// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useComposerFileDrop } from "./use-composer-file-drop";

it("accepts external files after a canceled page drag that never fires dragend", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const composer = document.body.appendChild(document.createElement("div"));
  const root = createRoot(composer);
  const onDropFiles = vi.fn();
  function Composer() {
    return useComposerFileDrop({ docked: true, composer, onDropFiles }).fileDropOverlay;
  }

  try {
    act(() => root.render(<Composer />));
    window.addEventListener("dragstart", (event) => event.preventDefault(), { once: true });
    composer.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));

    const files = [new File(["sample"], "sample.txt")];
    const drag = (type: string) => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        dataTransfer: { types: ["Files"], files },
      });
      act(() => {
        composer.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    expect(drag("dragover")).toBe(true);
    expect(drag("drop")).toBe(true);
    expect(onDropFiles).toHaveBeenCalledWith(files);
  } finally {
    act(() => root.unmount());
    composer.remove();
    vi.unstubAllGlobals();
  }
});
