// @vitest-environment jsdom
import { BoxGeometry, Mesh, Ray, Vector3 } from "three";
import { STLExporter } from "three/addons/exporters/STLExporter.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  cutOutline,
  cutPlane,
  hitModel,
  MODEL_PREVIEW_MAX_BYTES,
  meshesIn,
  modelTriangles,
  readModel,
} from "./model-file";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A GLB of one triangle, whose picture and, when asked, whose points live at outside addresses. */
function glb(outsideBuffer: boolean) {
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

it("reads an OBJ without fetching the material file it names", async () => {
  const asked = watchRequests();
  const text = "mtllib https://tracker.example/a.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";
  const model = await readModel(new TextEncoder().encode(text), "model/obj");
  expect(modelTriangles(model)).toHaveLength(9);
  expect(asked).toEqual([]);
});

it("refuses a file too large to read without freezing the page", async () => {
  const bytes = new Uint8Array(MODEL_PREVIEW_MAX_BYTES + 1);
  await expect(readModel(bytes, "model/stl")).rejects.toThrow("too large");
});

it("reads a text STL whose solids and facets are never closed", async () => {
  const text = `${"solid\nfacet\n".repeat(20_000)}vertex 0 0 0\nvertex 1e0 0 0\nvertex 0 +1. 0\n`;
  const model = await readModel(new TextEncoder().encode(text), "model/stl");
  expect([...modelTriangles(model)]).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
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

/** A box from -1 to 1, read back from an STL. */
async function box() {
  const text = new STLExporter().parse(new Mesh(new BoxGeometry(2, 2, 2)));
  return modelTriangles(await readModel(new TextEncoder().encode(text), "model/stl"));
}

it("outlines a cut where it crosses the surface, and nowhere past the model", async () => {
  const triangles = await box();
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
  const triangles = await box();
  const down = (x: number) => new Ray(new Vector3(x, 0.1, 5), new Vector3(0, 0, -1));
  const cut = cutPlane({ axis: 2, at: 0.5, above: false });
  expect(hitModel(triangles, down(0.2), null)?.z).toBeCloseTo(1);
  expect(hitModel(triangles, down(0.2), cut)?.z).toBeCloseTo(0.5);
  expect(hitModel(triangles, down(2), cut)).toBeNull();
  const fromBelow = new Ray(new Vector3(0.2, 0.1, -5), new Vector3(0, 0, 1));
  expect(hitModel(triangles, fromBelow, cut)?.z).toBeCloseTo(-1);
  const side = new Ray(new Vector3(5, 0.1, 0.8), new Vector3(-1, 0, 0));
  expect(hitModel(triangles, side, cut)).toBeNull();
  const above = cutPlane({ axis: 2, at: 0.5, above: true });
  expect(hitModel(triangles, side, above)?.x).toBeCloseTo(1);
});

it("keeps a mirrored part facing outwards", async () => {
  const part = new Mesh(new BoxGeometry(2, 2, 2));
  part.scale.x = -1;
  const ray = new Ray(new Vector3(0.2, 0.1, 5), new Vector3(0, 0, -1));
  const cut = cutPlane({ axis: 0, at: 0.5, above: false });
  expect(hitModel(modelTriangles(part), ray, cut)?.z).toBeCloseTo(1);
});
