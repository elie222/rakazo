// @vitest-environment jsdom
import { BoxGeometry, DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from "three";
import { STLExporter } from "three/addons/exporters/STLExporter.js";
import { afterEach, expect, it, vi } from "vitest";
import { cutOutline, cutPlane, hitModel, meshesIn, modelTriangles, readModel } from "./model-file";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A GLB of one triangle, whose picture and, when asked, whose points live at outside addresses. */
function glb(outsideBuffer: boolean, changes = {}) {
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ uri: "https://tracker.example/picture.png" }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    buffers: [
      { byteLength: 36, ...(outsideBuffer ? { uri: "https://tracker.example/points.bin" } : {}) },
    ],
    ...changes,
  });
  const text = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4));
  const points = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const bytes = new Uint8Array(12 + 8 + text.length + 8 + points.length);
  const header = new DataView(bytes.buffer);
  const words = [0x46546c67, 2, bytes.length, text.length, 0x4e4f534a];
  for (const [index, word] of words.entries()) header.setUint32(index * 4, word, true);
  bytes.set(text, 20);
  header.setUint32(20 + text.length, points.length, true);
  header.setUint32(24 + text.length, 0x004e4942, true);
  bytes.set(points, 28 + text.length);
  return bytes;
}

/** Every address the page is asked to load, none of which loads. */
function watchRequests() {
  const asked: string[] = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (request: Request | string) => {
    asked.push(typeof request === "string" ? request : request.url);
    throw new TypeError("refused");
  });
  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function (
    this: HTMLImageElement,
    address: string,
  ) {
    asked.push(address);
    queueMicrotask(() => this.dispatchEvent(new Event("error")));
  });
  return asked;
}

it("shows a GLB without fetching the outside picture it names", async () => {
  const asked = watchRequests();
  const model = await readModel(glb(false), "model/gltf-binary");
  expect(modelTriangles(model)).toHaveLength(9);
  expect(asked).toEqual(["data:,"]);
});

it("refuses a GLB whose points are at an outside address, without fetching them", async () => {
  const asked = watchRequests();
  await expect(readModel(glb(true), "model/gltf-binary")).rejects.toThrow();
  expect(asked.filter((address) => !address.startsWith("data:"))).toEqual([]);
});

/** Points of which the file holds only the first: the rest are left at zero. */
const sparse = (count: number) => ({
  componentType: 5126,
  count,
  type: "VEC3",
  sparse: {
    count: 1,
    indices: { bufferView: 0, componentType: 5121 },
    values: { bufferView: 0, byteOffset: 12 },
  },
});

it("refuses a GLB that declares more points than it has bytes", async () => {
  watchRequests();
  const bytes = glb(false, { accessors: [sparse(1_000_000)] });
  await expect(readModel(bytes, "model/gltf-binary")).rejects.toThrow("GLB count too large");
});

it("reads a GLB with a sparse morph target", async () => {
  watchRequests();
  const points = { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" };
  const primitives = [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }] }];
  const bytes = glb(false, {
    accessors: [points, sparse(3)],
    meshes: [{ primitives, weights: [1] }],
  });
  const model = await readModel(bytes, "model/gltf-binary");
  expect([...modelTriangles(model)]).toEqual([1, 0, 0, 1, 0, 0, 0, 1, 0]);
});

it.each([false, true])("lights an STL whose normals are all zero (binary: %s)", async (binary) => {
  const text =
    "solid made by a script\nfacet normal 0 0 0\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendfacet\nendsolid";
  const packed = new DataView(new ArrayBuffer(134));
  packed.setUint32(80, 1, true);
  packed.setFloat32(84 + 24, 1, true);
  packed.setFloat32(84 + 40, 1, true);
  const bytes = binary ? new Uint8Array(packed.buffer) : new TextEncoder().encode(text);
  const [mesh] = meshesIn(await readModel(bytes, "model/stl"));
  expect([...mesh!.geometry.attributes.normal!.array]).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1]);
});

const facet = "facet normal 0 0 1\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendfacet\n";
it.each([
  ["facets that never close", `solid a\n${"facet\n".repeat(20_000)}endsolid a\n`],
  ["solids that never close", `solid a\n${facet}endsolid a\n${"solid\n".repeat(20_000)}`],
  ["a binary count larger than the file", `${" ".repeat(80)}\u0002\0\0\0${"\0".repeat(50)}`],
])("refuses an STL with %s", async (_, text) => {
  await expect(readModel(new TextEncoder().encode(text), "model/stl")).rejects.toThrow("STL");
});

it("reads a text STL whose name holds the words that open its blocks", async () => {
  const text = `solid solid facet\n${facet}endsolid solid facet\n`;
  const model = await readModel(new TextEncoder().encode(text.repeat(2)), "model/stl");
  expect(modelTriangles(model)).toHaveLength(18);
});

/** A box from -1 to 1, read back from an STL. */
async function box() {
  const text = new STLExporter().parse(new Mesh(new BoxGeometry(2, 2, 2)));
  return readModel(new TextEncoder().encode(text), "model/stl");
}

it("outlines a cut where it crosses the surface, and nowhere past the model", async () => {
  const triangles = modelTriangles(await box());
  const outline = cutOutline(triangles, { axis: 2, at: 0.5, above: false });
  const points = Array.from({ length: outline.length / 3 }, (_, i) =>
    outline.slice(i * 3, i * 3 + 3),
  );
  expect(points.every(([x, y, z]) => z === 0.5 && Math.max(Math.abs(x!), Math.abs(y!)) === 1)).toBe(
    true,
  );
  const length = points.reduce(
    (sum, [x, y], i) =>
      i % 2 ? sum + Math.hypot(x! - points[i - 1]![0]!, y! - points[i - 1]![1]!) : sum,
    0,
  );
  expect(length).toBeCloseTo(8);
  expect(cutOutline(triangles, { axis: 2, at: 3, above: false })).toEqual([]);
});

it("pins the cut face, the kept surface, and nothing the cut took away", async () => {
  const model = await box();
  for (const mesh of meshesIn(model)) mesh.material = new MeshBasicMaterial({ side: DoubleSide });
  const down = (x: number) => new Raycaster(new Vector3(x, 0.1, 5), new Vector3(0, 0, -1));
  const cut = cutPlane({ axis: 2, at: 0.5, above: false });
  expect(hitModel(model, down(0.2), null)?.z).toBeCloseTo(1);
  expect(hitModel(model, down(0.2), cut)?.z).toBeCloseTo(0.5);
  expect(hitModel(model, down(2), cut)).toBeNull();
  const fromBelow = new Raycaster(new Vector3(0.2, 0.1, -5), new Vector3(0, 0, 1));
  expect(hitModel(model, fromBelow, cut)?.z).toBeCloseTo(-1);
  const side = new Raycaster(new Vector3(5, 0.1, 0.8), new Vector3(-1, 0, 0));
  expect(hitModel(model, side, cut)).toBeNull();
  const above = cutPlane({ axis: 2, at: 0.5, above: true });
  expect(hitModel(model, side, above)?.x).toBeCloseTo(1);
});
