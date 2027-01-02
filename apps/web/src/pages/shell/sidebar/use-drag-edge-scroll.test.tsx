// @vitest-environment ctrl-dom
import { act, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDragEdgeScroll, dragEdgeScrollVelocity } from "./drag-edge-scroll";

describe("dragEdgeScrollVelocity", () => {
  it("returns zero in the middle dead zone", () => {
    expect(dragEdgeScrollVelocity({ pointerY: 200, rectTop: 0, rectBottom: 400 })).toBe(0);
  });

  it("ramps upward near the top edge and downward near the bottom", () => {
    const topOuter = dragEdgeScrollVelocity({ pointerY: 0, rectTop: 0, rectBottom: 400 });
    const topInner = dragEdgeScrollVelocity({ pointerY: 40, rectTop: 0, rectBottom: 400 });
    const bottomOuter = dragEdgeScrollVelocity({ pointerY: 400, rectTop: 0, rectBottom: 400 });
    const bottomInner = dragEdgeScrollVelocity({ pointerY: 360, rectTop: 0, rectBottom: 400 });
    expect(topOuter).toBeLessThan(0);
    expect(topInner).toBeLessThan(0);
    expect(topOuter).toBeLessThan(topInner);
    expect(bottomOuter).toBeGreaterThan(0);
    expect(bottomInner).toBeGreaterThan(0);
    expect(bottomOuter).toBeGreaterThan(bottomInner);
    expect(topOuter).toBe(-720);
    expect(bottomOuter).toBe(720);
  });

  it("shrinks the hot zone on a short container", () => {
    // Height 80 → zone = 20. Pointer 30px from the top is outside that zone.
    expect(dragEdgeScrollVelocity({ pointerY: 30, rectTop: 0, rectBottom: 80 })).toBe(0);
    expect(dragEdgeScrollVelocity({ pointerY: 5, rectTop: 0, rectBottom: 80 })).toBeLessThan(0);
  });

  it("returns zero for an empty rect", () => {
    expect(dragEdgeScrollVelocity({ pointerY: 0, rectTop: 10, rectBottom: 10 })).toBe(0);
  });
});

describe("createDragEdgeScroll", () => {
  let root: Root;
  let container: HTMLDivElement;
  let list: HTMLDivElement;
  let row: HTMLButtonElement;
  let frames: FrameRequestCallback[];
  let frameId: number;
  let now: number;

  function List({ height = 200, scrollHeight = 800 }: { height?: number; scrollHeight?: number }) {
    const [edge] = useState(() => createDragEdgeScroll());
    useEffect(() => () => edge.dispose(), [edge]);
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: a test double for the sidebar scroll list.
      <div
        data-testid="list"
        style={{ height }}
        onDragStart={edge.onDragStart}
        onDragOver={edge.onDragOver}
        onDragLeave={edge.onDragLeave}
        onDrop={edge.onDrop}
        ref={(node) => {
          if (!node) return;
          Object.defineProperty(node, "clientHeight", { configurable: true, get: () => height });
          Object.defineProperty(node, "scrollHeight", {
            configurable: true,
            get: () => scrollHeight,
          });
          node.getBoundingClientRect = () =>
            ({
              top: 0,
              bottom: height,
              left: 0,
              right: 200,
              width: 200,
              height,
              x: 0,
              y: 0,
              toJSON() {
                return {};
              },
            }) as DOMRect;
        }}
      >
        <button type="button" draggable data-testid="row">
          Bot
        </button>
      </div>
    );
  }

  function Harness(props: { height?: number; scrollHeight?: number }) {
    const [mounted, setMounted] = useState(true);
    return (
      <>
        {mounted ? <List {...props} /> : null}
        <button type="button" data-testid="unmount" onClick={() => setMounted(false)}>
          Unmount
        </button>
      </>
    );
  }

  function dragEvent(
    type: string,
    target: EventTarget,
    {
      clientX = 100,
      clientY,
      relatedTarget,
      bubbles = true,
    }: {
      clientX?: number;
      clientY?: number;
      relatedTarget?: EventTarget | null;
      bubbles?: boolean;
    } = {},
  ) {
    const event = new Event(type, { bubbles, cancelable: true }) as DragEvent;
    Object.defineProperty(event, "clientX", { value: clientX });
    Object.defineProperty(event, "clientY", { value: clientY ?? 0 });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        effectAllowed: "move",
        dropEffect: "none",
        setData() {},
        getData() {
          return "";
        },
      },
    });
    if (relatedTarget !== undefined) {
      Object.defineProperty(event, "relatedTarget", { value: relatedTarget });
    }
    Object.defineProperty(event, "target", { value: target });
    return event;
  }

  function flushFrames(times = 1, stepMs = 16) {
    for (let i = 0; i < times; i += 1) {
      const queued = frames.splice(0);
      now += stepMs;
      for (const callback of queued) callback(now);
    }
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    frames = [];
    frameId = 0;
    now = 1_000;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      frameId += 1;
      return frameId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      void id;
      frames = [];
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root.render(<Harness />));
    list = container.querySelector('[data-testid="list"]')!;
    row = container.querySelector('[data-testid="row"]')!;
    list.scrollTop = 0;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("scrolls down while a roster drag sits on the bottom edge", () => {
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    expect(frames).toHaveLength(1);
    flushFrames(3);
    expect(list.scrollTop).toBeGreaterThan(0);
  });

  it("scrolls up while a roster drag sits on the top edge", () => {
    list.scrollTop = 400;
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 5 }));
    });
    flushFrames(3);
    expect(list.scrollTop).toBeLessThan(400);
  });

  it("does not call preventDefault on container dragover", () => {
    const event = dragEvent("dragover", list, { clientY: 195 });
    const preventDefault = vi.spyOn(event, "preventDefault");
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(event);
    });
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("ignores a drag that did not start on a draggable row", () => {
    act(() => {
      list.dispatchEvent(dragEvent("dragstart", list, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    expect(frames).toHaveLength(0);
    expect(list.scrollTop).toBe(0);
  });

  it("pauses when the pointer leaves the list, then resumes on re-entry", () => {
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    flushFrames(2);
    const afterEdge = list.scrollTop;
    expect(afterEdge).toBeGreaterThan(0);

    act(() => {
      list.dispatchEvent(
        dragEvent("dragleave", list, { clientY: 195, relatedTarget: document.body }),
      );
    });
    expect(frames).toHaveLength(0);
    const paused = list.scrollTop;

    act(() => {
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    flushFrames(2);
    expect(list.scrollTop).toBeGreaterThan(paused);
    expect(list.scrollTop).toBeGreaterThan(afterEdge);
  });

  it("keeps scrolling when dragleave stays inside a child", () => {
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    flushFrames(1);
    act(() => {
      list.dispatchEvent(dragEvent("dragleave", list, { clientY: 195, relatedTarget: row }));
    });
    expect(frames.length).toBeGreaterThan(0);
    const before = list.scrollTop;
    flushFrames(2);
    expect(list.scrollTop).toBeGreaterThan(before);
  });

  it("handles null relatedTarget on dragleave by pointer bounds", () => {
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    flushFrames(2);
    const before = list.scrollTop;

    // WebKit omits relatedTarget on child transitions while the pointer stays inside.
    act(() => {
      list.dispatchEvent(
        dragEvent("dragleave", list, { clientX: 50, clientY: 195, relatedTarget: null }),
      );
    });
    expect(frames.length).toBeGreaterThan(0);
    flushFrames(2);
    expect(list.scrollTop).toBeGreaterThan(before);

    // Leaving the window reports null relatedTarget at or outside the container edge.
    act(() => {
      list.dispatchEvent(
        dragEvent("dragleave", list, { clientX: 0, clientY: 195, relatedTarget: null }),
      );
    });
    expect(frames).toHaveLength(0);
  });

  it("stops at the bottom scroll bound", () => {
    act(() => root.render(<Harness height={200} scrollHeight={260} />));
    list = container.querySelector('[data-testid="list"]')!;
    row = container.querySelector('[data-testid="row"]')!;
    list.scrollTop = 50;
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    flushFrames(20);
    expect(list.scrollTop).toBe(60);
    expect(frames).toHaveLength(0);
  });

  it("clears the loop on drop, window dragend, blur, and unmount", () => {
    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    expect(frames).toHaveLength(1);
    act(() => {
      list.dispatchEvent(dragEvent("drop", list, { clientY: 195 }));
    });
    expect(frames).toHaveLength(0);

    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    expect(frames).toHaveLength(1);
    act(() => {
      window.dispatchEvent(new Event("dragend"));
    });
    expect(frames).toHaveLength(0);

    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    expect(frames).toHaveLength(1);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(frames).toHaveLength(0);

    act(() => {
      row.dispatchEvent(dragEvent("dragstart", row, { clientY: 100 }));
      list.dispatchEvent(dragEvent("dragover", list, { clientY: 195 }));
    });
    expect(frames).toHaveLength(1);
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="unmount"]')?.click();
    });
    expect(frames).toHaveLength(0);
  });
});
