// @vitest-environment jsdom
import type { Scene } from "three";
import { BoxGeometry, Mesh, PlaneGeometry, Vector3 } from "three";
import { STLExporter } from "three/addons/exporters/STLExporter.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** Told how many shapes of the model each drawing shows. */
const rendered = vi.hoisted(() => vi.fn());
/** Told how solid the background is each time the canvas is cleared. */
const cleared = vi.hoisted(() => vi.fn());
// Drawing needs a graphics card, which tests do not have.
vi.mock("three", async (original) => ({
  ...(await original<typeof import("three")>()),
  WebGLRenderer: class {
    domElement = document.createElement("canvas");
    setPixelRatio() {}
    setSize() {}
    clearAlpha = 1;
    setClearAlpha(alpha: number) {
      this.clearAlpha = alpha;
    }
    clear() {
      cleared(this.clearAlpha);
    }
    async compileAsync() {}
    getContext() {
      return { readPixels() {} };
    }
    render(scene: Scene) {
      scene.updateMatrixWorld();
      const [model] = scene.children;
      let shown = 0;
      model!.traverse(({ type, layers }) => type !== "Group" && layers.isEnabled(0) && shown++);
      rendered(shown);
    }
    dispose() {}
    forceContextLoss() {}
  },
}));
vi.mock("three/addons/helpers/ViewHelper.js", () => ({
  ViewHelper: class {
    location = {};
    setLabels() {}
    render() {}
    dispose() {}
  },
}));

import { openModelView } from "./model-view";

let frame: HTMLElement;
let resize = () => {};
let size = { width: 800, height: 600 };
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(resized: () => void) {
        resize = resized;
      }
      observe() {}
      disconnect() {}
    },
  );
  size = { width: 800, height: 600 };
  frame = document.createElement("div");
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => size.width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => size.height);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = (shape: BoxGeometry | PlaneGeometry) =>
  openModelView(
    frame,
    new TextEncoder().encode(new STLExporter().parse(new Mesh(shape))),
    "model/stl",
  );
/** Whether the cut takes `point` away. */
const cutsAway = (view: Awaited<ReturnType<typeof open>>, point: Vector3) => {
  const moved = vi.fn();
  view.follow(point, moved)();
  return moved.mock.lastCall![2] as boolean;
};

it.each([
  { what: "box", shape: new BoxGeometry(10, 10, 34), low: -17, high: 17 },
  { what: "flat sheet", shape: new PlaneGeometry(10, 10), low: 0, high: 0 },
])("keeps or takes away all of a $what at the ends of the cut", async ({ shape, low, high }) => {
  const view = await open(shape);
  const { min, max } = view.bounds;
  const faces = [low, high].map((z) => new Vector3(1, 1, z));
  const taken = (at: number, above: boolean) => {
    view.setCut({ axis: 2, at, above });
    return faces.map((face) => cutsAway(view, face));
  };
  expect(taken(max.z, false)).toEqual([false, false]);
  expect(taken(min.z, false)).toEqual([true, true]);
  expect(taken(min.z, true)).toEqual([false, false]);
  expect(taken(max.z, true)).toEqual([true, true]);
  expect(Number(view.format(max.z))).toBe(high);
});

it("keeps a pin on the cut face, from either side of the cut", async () => {
  const view = await open(new BoxGeometry(10, 10, 34));
  view.setCut({ axis: 2, at: 1.7, above: false });
  const pin = view.hit(400, 300)!;
  expect(view.format(pin.z)).toBe("1.70");
  expect(cutsAway(view, pin)).toBe(false);
  view.setCut({ axis: 2, at: 1.7, above: true });
  expect(cutsAway(view, pin)).toBe(false);
  view.setCut({ axis: 2, at: 1.6, above: false });
  expect(cutsAway(view, pin)).toBe(true);
});

it.each([
  ["a line", "l 1 2"],
  ["a point", "p 3"],
])("pins %s a few pixels from the click, on the side the cut keeps", async (_, drawn) => {
  const text = `v -5 0 0\nv 5 0 0\nv 0 0 0\nv 0 5 0\nv 0 -5 0\nl 4 4\nl 5 5\n${drawn}\n`;
  const view = await openModelView(frame, new TextEncoder().encode(text), "model/obj");
  expect(view.hit(400, 304)!.length()).toBeLessThan(0.2);
  expect(view.hit(400, 330)).toBeNull();
  view.setCut({ axis: 2, at: 1, above: false });
  expect(view.hit(400, 304)).not.toBeNull();
  view.setCut({ axis: 2, at: 1, above: true });
  expect(view.hit(400, 304)).toBeNull();
});

it.each([1e-30, 1e30])("refuses a model too small or large to draw (%s)", async (size) => {
  const text = `v 0 0 0\nv ${size} 0 0\nv 0 ${size} 0\nf 1 2 3\n`;
  await expect(openModelView(frame, new TextEncoder().encode(text), "model/obj")).rejects.toThrow(
    "no size to show",
  );
  expect(frame.children).toHaveLength(0);
});

it("fits the model again on reset after the window was made narrow", async () => {
  const view = await open(new BoxGeometry(10, 10, 10));
  const fits = () => {
    const across: number[] = [];
    for (const x of [-5, 5])
      for (const y of [-5, 5])
        for (const z of [-5, 5]) view.follow(new Vector3(x, y, z), (left) => across.push(left))();
    return Math.min(...across) >= 0 && Math.max(...across) <= size.width;
  };
  expect(fits()).toBe(true);
  size.width = 200;
  resize();
  expect(fits()).toBe(false);
  view.resetView();
  expect(fits()).toBe(true);
});

it("turns the model with the arrow keys, and moves it with Shift, the way they point", async () => {
  const view = await open(new BoxGeometry(10, 10, 10));
  const front = view.hit(400, 300)!;
  const place = () => {
    const moved = vi.fn();
    view.follow(front, moved)();
    return moved.mock.lastCall as [number, number];
  };
  const press = (key: string, shiftKey = false) =>
    view.canvas.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey }));
  for (const shift of [false, true]) {
    press("ArrowRight", shift);
    expect(place()[0]).toBeGreaterThan(410);
    press("ArrowLeft", shift);
    press("ArrowDown", shift);
    expect(place()[1]).toBeGreaterThan(310);
    press("ArrowUp", shift);
    expect(place()[0]).toBeCloseTo(400);
    expect(place()[1]).toBeCloseTo(300);
  }
});

it("never writes a place as minus zero", async () => {
  const view = await open(new BoxGeometry(10, 10, 34));
  expect(view.format(-0.0001)).toBe("0.00");
});

it("shows the page behind the model from the first drawing on", async () => {
  cleared.mockReset();
  await open(new BoxGeometry(10, 10, 10));
  expect(cleared.mock.calls).toEqual([[0]]);
});

it("draws each kind of shape alone when there are many, and stops once it is closed", async () => {
  const kinds = Array.from({ length: 9 }, (_, weights) => ({
    primitives: [{ attributes: { POSITION: 0 }, targets: Array(weights).fill({ POSITION: 0 }) }],
  }));
  const text = JSON.stringify({
    asset: { version: "2.0" },
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
    meshes: kinds,
    nodes: kinds.map((_, mesh) => ({ mesh })),
    scenes: [{ nodes: [...kinds.keys()] }],
  });
  const json = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4));
  const chunk = (type: number, data: Uint8Array) => [
    ...new Uint8Array(new Uint32Array([data.length, type]).buffer),
    ...data,
  ];
  const points = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const chunks = [...chunk(0x4e4f534a, json), ...chunk(0x004e4942, points)];
  const header = new Uint8Array(new Uint32Array([0x46546c67, 2, 12 + chunks.length]).buffer);
  const openAll = () =>
    openModelView(frame, new Uint8Array([...header, ...chunks]), "model/gltf-binary");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  document.body.append(frame);
  rendered.mockReset();
  await openAll();
  expect(rendered.mock.calls.flat()).toEqual([...Array(9).fill(1), 9]);
  rendered.mockReset().mockImplementation(() => frame.remove());
  await openAll();
  expect(rendered.mock.calls.flat()).toEqual([1, 9]);
});
