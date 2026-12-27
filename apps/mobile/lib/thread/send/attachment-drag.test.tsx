// @vitest-environment jsdom

import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAttachmentDrag } from "./attachment-drag";

let root: Root;
let container: HTMLElement;
let drag: ReturnType<typeof useAttachmentDrag>;
const onMove = vi.fn();
let rowTop = 500;
const row = {
  current: {
    measureInWindow: (done: (x: number, y: number, width: number, height: number) => void) =>
      done(0, rowTop, 0, 0),
  },
};

function Probe({ ids }: { ids: string[] }) {
  drag = useAttachmentDrag(
    ids.map((id) => ({ id })),
    onMove,
    row,
  );
  return drag.drawn.map(({ key }) => <i key={key} id={key} />);
}
function render(ids: string[]) {
  act(() => root.render(<Probe ids={ids} />));
  measure();
}
/** The files as they look, with the dragged one in the room kept for it. */
const order = () =>
  drag.drawn
    .filter(({ file }) => !file || file.id !== drag.held?.id)
    .map(({ file }) => file?.id ?? drag.held!.id);

/** Lays the files out in one line, "wide" three times as wide as the others. */
function measure() {
  let x = 0;
  for (const id of order()) {
    const width = id === "wide" ? 300 : 100;
    drag.measured(id, { x, y: 0, width, height: 40 });
    x += width;
  }
}
function move(x: number) {
  act(() => drag.move(x, 0));
  measure();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onMove.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("makes room while a file is dragged and moves it once, at the drop", () => {
  render(["a", "wide", "c"]);
  act(() => void drag.start(50, 20));
  move(120);
  expect(order()).toEqual(["wide", "a", "c"]);
  // The places have changed under the finger; a small move must not swap them back.
  move(121);
  expect(order()).toEqual(["wide", "a", "c"]);
  move(390);
  expect(order()).toEqual(["wide", "c", "a"]);
  // It is still drawn from where it was picked up, so it stays under the finger.
  expect(drag.held).toMatchObject({ id: "a", x: 0 });
  expect(onMove).not.toHaveBeenCalled();
  act(() => drag.end(true, 390, 0));
  expect(onMove).toHaveBeenCalledExactlyOnceWith("a", "c");
});

it("takes no file out of the view tree until the drop", () => {
  render(["a", "b", "c"]);
  const views = new MutationObserver(() => {});
  views.observe(container, { childList: true });
  act(() => void drag.start(50, 20));
  for (const [x, look] of [
    [100, "bac"],
    [200, "bca"],
    [100, "bac"],
    [0, "abc"],
    [200, "bca"],
  ] as const) {
    move(x);
    expect(order().join("")).toBe(look);
  }
  const moved = views
    .takeRecords()
    .flatMap(({ removedNodes }) => [...removedNodes].map((node) => (node as Element).id));
  expect(moved.filter((id) => ["a", "b", "c"].includes(id))).toEqual([]);
});

it("keeps the dragged file in place on screen when the row grows upward", () => {
  render(["a", "wide", "c"]);
  act(() => void drag.start(50, 20));
  expect(drag.held?.y).toBe(0);
  rowTop -= 43;
  move(120);
  expect(drag.held?.y).toBe(43);
  act(() => drag.end(false, 120, 0));
  // Picked up again, it starts from where the row is now.
  act(() => void drag.start(50, 20));
  expect(drag.held?.y).toBe(0);
});

it.each([
  ["it is cancelled", () => {}, false],
  ["a file is added", () => render(["a", "b", "c", "d"]), true],
  ["a file is removed", () => render(["a", "b"]), true],
])("goes back to the real order when %s", (_, change, dropped) => {
  render(["a", "b", "c"]);
  act(() => void drag.start(50, 20));
  move(100);
  expect(order()).toEqual(["b", "a", "c"]);
  change();
  act(() => drag.end(dropped, 100, 0));
  expect(order().slice(0, 2)).toEqual(["a", "b"]);
  expect(onMove).not.toHaveBeenCalled();
});
