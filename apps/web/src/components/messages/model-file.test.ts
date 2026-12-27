// @vitest-environment jsdom
import type { MeshStandardMaterial } from "three";
import {
  BoxGeometry,
  DoubleSide,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Vector3,
} from "three";
import { STLExporter } from "three/addons/exporters/STLExporter.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  cutOutline,
  cutPlane,
  hitModel,
  MODEL_PREVIEW_MAX_BYTES,
  ModelTooLargeError,
  meshesIn,
  modelBounds,
  modelParts,
  readModel,
} from "./model-file";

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
  expect(modelParts(model)[0]!.triangles).toHaveLength(9);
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

it.each([
  ["in one place", glb(false, { accessors: [sparse(10_000_000)] })],
  ["a little at a time", glb(false, { accessors: Array(200).fill(sparse(30_000)) })],
  [
    "by reading its points again and again",
    glb(false, {
      accessors: Array(2_000).fill({
        bufferView: 0,
        componentType: 5121,
        count: 3_000,
        type: "VEC3",
      }),
    }),
  ],
])("refuses a small GLB that asks for much memory %s", async (_, bytes) => {
  watchRequests();
  await expect(readModel(bytes, "model/gltf-binary")).rejects.toThrow(ModelTooLargeError);
});

const threePoints = { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" };
const inScene = (nodes: object[]) => ({ nodes, scenes: [{ nodes: [...nodes.keys()] }] });
const manyNodes = inScene(Array(200).fill({ mesh: 0 }));
const drawnBy = (primitive: object) => ({
  meshes: [{ primitives: [{ attributes: { POSITION: 0 }, ...primitive }] }],
});
/** Seven things that each make a program of their own, on or off. */
const EFFECTS = {
  KHR_materials_anisotropy: { anisotropyStrength: 1 },
  KHR_materials_clearcoat: { clearcoatFactor: 1 },
  KHR_materials_dispersion: { dispersion: 1 },
  KHR_materials_iridescence: { iridescenceFactor: 1 },
  KHR_materials_sheen: { sheenColorFactor: [1, 0, 0] },
  KHR_materials_transmission: { transmissionFactor: 1 },
  KHR_materials_volume: { thicknessFactor: 1 },
};
const corners = (count: number) => ({ componentType: 5121, count, type: "SCALAR" });
it.each([
  [
    "GLB that repeats its parts",
    "model/gltf-binary",
    glb(false, {
      ...manyNodes,
      accessors: [threePoints],
      meshes: [{ primitives: Array(200).fill({ attributes: { POSITION: 0 } }) }],
    }),
  ],
  [
    "GLB that bends one shape many times",
    "model/gltf-binary",
    glb(false, {
      ...manyNodes,
      accessors: [sparse(1_000_000)],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 0 }] }] }],
    }),
  ],
  [
    "GLB with very many copies",
    "model/gltf-binary",
    glb(false, {
      accessors: [threePoints, sparse(5_000_000)],
      nodes: [
        { mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } } },
      ],
      extensionsUsed: ["EXT_mesh_gpu_instancing"],
    }),
  ],
  [
    "GLB whose parts share a long list of points it bends",
    "model/gltf-binary",
    glb(false, {
      accessors: [sparse(1_000_000), corners(3)],
      meshes: [
        {
          primitives: Array(20).fill({
            attributes: { POSITION: 0 },
            indices: 1,
            targets: [{ POSITION: 0 }],
          }),
        },
      ],
    }),
  ],
  [
    "GLB that names one node again and again",
    "model/gltf-binary",
    glb(false, { accessors: [threePoints], scenes: [{ nodes: Array(20_000).fill(0) }] }),
  ],
  [
    "GLB that copies its data again and again",
    "model/gltf-binary",
    glb(false, { bufferViews: Array(2_000_000).fill({ buffer: 0, byteLength: 36 * 20 }) }),
  ],
  [
    "GLB with a long strip of triangles",
    "model/gltf-binary",
    glb(false, {
      accessors: [threePoints, corners(6_000_000)],
      ...drawnBy({ indices: 1, mode: 5 }),
    }),
  ],
  [
    "GLB that copies a long list of blend shape weights",
    "model/gltf-binary",
    glb(false, {
      ...manyNodes,
      accessors: [threePoints],
      meshes: [{ ...drawnBy({ targets: [{}] }).meshes[0], weights: Array(100_000).fill(0) }],
    }),
  ],
  [
    "GLB with very many small pictures",
    "model/gltf-binary",
    glb(false, { images: Array(4_000).fill({ uri: "data:image/png,", mimeType: "image/png" }) }),
  ],
  [
    "GLB with very many kinds of material",
    "model/gltf-binary",
    glb(false, {
      ...inScene(Array.from({ length: 128 }, (_, mesh) => ({ mesh }))),
      accessors: [threePoints],
      materials: Array.from({ length: 128 }, (_, kind) => ({
        extensions: Object.fromEntries(
          Object.entries(EFFECTS).filter((_, bit) => (kind >> bit) & 1),
        ),
      })),
      meshes: Array.from({ length: 128 }, (_, material) => drawnBy({ material }).meshes[0]),
    }),
  ],
  [
    "GLB with very many bones",
    "model/gltf-binary",
    glb(false, { accessors: [threePoints], skins: [{ joints: Array(40_000).fill(0) }] }),
  ],
  ["OBJ with an endless face", "model/obj", `f${" 1 2 3".repeat(4_000_000)}\n`],
  ["OBJ with an endless line", "model/obj", `l${" 1".repeat(3_000_000)}\n`],
  ["OBJ with endless points", "model/obj", `p${" 1".repeat(6_000_000)}\n`],
  ["OBJ of points nothing is drawn from", "model/obj", `f 1 1 1\n${"v\n".repeat(2_000_000)}`],
])("refuses a %s before building it", async (_, mimeType, file) => {
  watchRequests();
  const bytes = typeof file === "string" ? new TextEncoder().encode(file) : file;
  await expect(readModel(bytes, mimeType)).rejects.toThrow(ModelTooLargeError);
});

it("counts the pictures of a GLB by their size, whatever they are packed into", async () => {
  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function (
    this: HTMLImageElement,
  ) {
    this.width = this.height = 16_384;
    queueMicrotask(() => this.dispatchEvent(new Event("load")));
  });
  const withPictures = (count: number) =>
    glb(false, {
      materials: Array.from({ length: count }, (_, index) => ({
        pbrMetallicRoughness: { baseColorTexture: { index } },
      })),
      textures: Array.from({ length: count }, (_, source) => ({ source })),
      images: Array.from({ length: count }, (_, index) => ({ uri: `data:image/png,${index}` })),
      meshes: [
        {
          primitives: Array.from({ length: count }, (_, material) => ({
            attributes: { POSITION: 0 },
            material,
          })),
        },
      ],
    });
  await expect(readModel(withPictures(1), "model/gltf-binary")).resolves.toBeDefined();
  await expect(readModel(withPictures(2), "model/gltf-binary")).rejects.toThrow(ModelTooLargeError);
});

it("goes only over what is drawn when many parts share one long list of points", async () => {
  watchRequests();
  const bytes = glb(false, {
    accessors: [{ ...sparse(1_000_000), max: undefined }, corners(3)],
    meshes: [{ primitives: Array(2_000).fill({ attributes: { POSITION: 0 }, indices: 1 }) }],
  });
  const model = await readModel(bytes, "model/gltf-binary");
  expect(modelBounds(model, modelParts(model)).getSize(new Vector3()).length()).toBe(0);
  // The first point is off zero and no other is drawn, so a walk over all of them would show.
  for (const { geometry } of meshesIn(model)) expect(geometry.boundingSphere!.radius).toBe(0);
});

it.each(["model/obj", "model/stl"])(
  "refuses a surface drawn over itself (%s)",
  async (mimeType) => {
    const three = ["0 0 0", "1 0 0", "0 1 0"];
    const text =
      mimeType === "model/obj"
        ? `v ${three.join("\nv ")}\n${"f 1 2 3\n".repeat(10_000)}`
        : `solid\n${`vertex ${three.join("\nvertex ")}\n`.repeat(10_000)}`;
    const model = await readModel(new TextEncoder().encode(text), mimeType);
    expect(() => modelBounds(model, modelParts(model))).toThrow(ModelTooLargeError);
  },
);

it("reads a GLB without its notes, names, lights, cameras and unknown extensions", async () => {
  const asked = watchRequests();
  const note = "x".repeat(10_000);
  const extra = { name: note, extras: { note }, extensions: { MADE_UP: { note } } };
  const light = { ...extra.extensions, KHR_lights_punctual: { light: 0 } };
  const bytes = glb(false, {
    ...inScene(Array(2).fill({ ...extra, mesh: 0, camera: 0, extensions: light })),
    accessors: [threePoints],
    cameras: [{ type: "perspective", perspective: { yfov: 1, znear: 1 } }],
    extensions: { KHR_lights_punctual: { lights: [{ type: "point" }] } },
    extensionsRequired: ["KHR_lights_punctual"],
    materials: [{ ...extra, pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }],
    meshes: [
      { ...extra, primitives: [{ ...extra, attributes: { POSITION: 0, _NOTE: 0 }, material: 0 }] },
    ],
  });
  const model = await readModel(bytes, "model/gltf-binary");
  const kinds = new Set<string>();
  model.traverse(({ type }) => kinds.add(type));
  expect([...kinds]).toEqual(["Group", "Mesh"]);
  expect(JSON.stringify(model.toJSON())).not.toContain(note);
  const [mesh] = meshesIn(model);
  expect(Object.keys(mesh!.geometry.attributes)).toEqual(["position"]);
  expect((mesh!.material as MeshStandardMaterial).color.getHex()).toBe(0xff0000);
  expect(asked).toEqual([]);
});

it("opens only the kinds of picture a GLB may hold", async () => {
  const asked = watchRequests();
  vi.stubGlobal("URL", {
    createObjectURL: (blob: Blob) => `blob:${blob.type}`,
    revokeObjectURL: () => {},
  });
  const images = [
    { uri: " data:image/svg+xml,<svg/>" },
    { uri: "DATA:image/svg+xml,<svg/>" },
    { bufferView: 0, mimeType: "image/svg+xml" },
    { uri: "data:image/webp;base64,", mimeType: "image/webp" },
    { bufferView: 0, mimeType: "image/jpeg" },
  ];
  const bytes = glb(false, {
    images,
    textures: images.map((_, source) => ({ source })),
    materials: images.map((_, index) => ({ emissiveTexture: { index } })),
    meshes: [
      { primitives: images.map((_, material) => ({ attributes: { POSITION: 0 }, material })) },
    ],
  });
  await readModel(bytes, "model/gltf-binary");
  expect(asked.filter((address) => address !== "data:,").sort()).toEqual([
    "blob:image/jpeg",
    "data:image/webp;base64,",
  ]);
});

it("leaves out animations and scenes that are never shown", async () => {
  watchRequests();
  const channel = { sampler: 0, target: { node: 0, path: "rotation" } };
  const bytes = glb(false, {
    accessors: [
      threePoints,
      { componentType: 5120, count: 3_000_000, normalized: true, type: "VEC4" },
      { componentType: 5126, count: 2, type: "SCALAR" },
    ],
    animations: [{ samplers: [{ input: 2, output: 1 }], channels: Array(3_000).fill(channel) }],
    scenes: Array(100_000).fill({ nodes: [0] }),
    scene: 1,
  });
  expect(modelParts(await readModel(bytes, "model/gltf-binary"))).toHaveLength(1);
});

it("reads an OBJ of very many names as one part", async () => {
  const text = `v 0 0 0\nv 1 0 0\nv 0 1 0\n${"\fo\nusemtl a\nf 1 2 3\n".repeat(40_000)}`;
  const parts = modelParts(await readModel(new TextEncoder().encode(text), "model/obj"));
  expect(parts.map(({ triangles }) => triangles.length)).toEqual([40_000 * 9]);
});

it.each([
  ["model/stl", "solid part\nvertex X 0 0\nvertex Y 0 0\nvertex X 1 0\n".padEnd(90)],
  ["model/obj", "v X 0 0\nv Y 0 0\nv X 1 0\nf 1 2 3\n"],
])("keeps the shape of a part drawn far from zero (%s)", async (mimeType, text) => {
  const far = text.replaceAll("X", "4500000.25").replaceAll("Y", "4500000.35");
  const model = await readModel(new TextEncoder().encode(far), mimeType);
  const parts = modelParts(model);
  expect(parts[0]!.triangles[3]).toBeCloseTo(0.1, 6);
  expect(modelBounds(model, parts).max.x).toBeCloseTo(4_500_000.35, 6);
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
  expect([...modelParts(model)[0]!.triangles]).toEqual([1, 0, 0, 1, 0, 0, 0, 1, 0]);
});

it("reads a small GLB whose long blend shape animation is mostly left out", async () => {
  watchRequests();
  const points = { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" };
  const times = { bufferView: 0, componentType: 5126, count: 9, type: "SCALAR" };
  const primitives = [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 0 }] }];
  const bytes = glb(false, {
    accessors: [points, times, { ...sparse(93_600), type: "SCALAR" }],
    meshes: [{ primitives, weights: [0] }],
    animations: [
      {
        samplers: [{ input: 1, output: 2 }],
        channels: [{ sampler: 0, target: { node: 0, path: "weights" } }],
      },
    ],
  });
  expect(modelParts(await readModel(bytes, "model/gltf-binary"))).toHaveLength(1);
});

it("reads an OBJ without fetching the material file it names", async () => {
  const asked = watchRequests();
  const text = "mtllib https://tracker.example/a.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";
  const model = await readModel(new TextEncoder().encode(text), "model/obj");
  expect(modelParts(model)[0]!.triangles).toHaveLength(9);
  expect(asked).toEqual([]);
});

it.each([
  {
    what: "faces and lines",
    lines: "f 1 2 3\nl 1 2 \\\n3\nf -3 -2 -1",
    kinds: ["Mesh", "LineSegments"],
  },
  { what: "faces and a level of detail", lines: "lod 1\nf 1 2 3\nf 1 2 3", kinds: ["Mesh"] },
  { what: "only lines", lines: "l 1 2 3", kinds: ["LineSegments"] },
  { what: "only points", lines: "", kinds: ["Points"] },
])("shows all of an OBJ part with $what", async ({ lines, kinds }) => {
  const text = `o part\nv 0 0 0\nv 1 0 0\nv 0 1 0\n${lines}\n`;
  const model = await readModel(new TextEncoder().encode(text), "model/obj");
  const drawn: string[] = [];
  model.traverse(({ type }) => type !== "Group" && drawn.push(type));
  expect(drawn).toEqual(kinds);
  for (const { triangles } of modelParts(model)) expect(triangles).toHaveLength(18);
});

it.each(["model/stl", "model/gltf-binary", "model/obj"])(
  "refuses a file too large to read without freezing the page (%s)",
  async (mimeType) => {
    const bytes = new Uint8Array(MODEL_PREVIEW_MAX_BYTES + 1);
    await expect(readModel(bytes, mimeType)).rejects.toThrow("too large");
  },
);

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

const facet = "facet normal 0 0 1\nvertex 0 0 0\nvertex 1e0 0 0\nvertex 0 +1. 0\nendfacet\n";
it.each([
  ["never closes its solids and facets", `${"solid\nfacet\n".repeat(20_000)}${facet}`],
  ["is cut short", `solid part\n${facet}facet normal 0 0 1\nouter loop\nvertex 1 1`],
  ["is cut short in a number", `solid part\n${facet}${facet.slice(0, facet.indexOf("+1."))}-`],
  ["is written in capitals", `solid part\n${facet}endsolid part\n`.toUpperCase()],
])("opens what there is of a text STL that %s", async (_, text) => {
  const model = await readModel(new TextEncoder().encode(text), "model/stl");
  expect([...modelParts(model)[0]!.triangles]).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
});

it("reads a binary STL that starts like a text one and ends in bytes of its own", async () => {
  const packed = new DataView(new ArrayBuffer(134 + 12));
  new Uint8Array(packed.buffer).set(new TextEncoder().encode("solid part"));
  packed.setUint32(80, 1, true);
  packed.setFloat32(84 + 24, 1, true);
  packed.setFloat32(84 + 40, 1, true);
  const model = await readModel(new Uint8Array(packed.buffer), "model/stl");
  expect([...modelParts(model)[0]!.triangles]).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
});

it("refuses a binary STL with a count larger than the file", async () => {
  const text = `${" ".repeat(80)}\u0002\0\0\0${"\0".repeat(50)}`;
  await expect(readModel(new TextEncoder().encode(text), "model/stl")).rejects.toThrow("STL");
});

it("reads a text STL whose name holds the words that open its blocks", async () => {
  const text = `solid solid facet\n${facet}endsolid solid facet\n`;
  const model = await readModel(new TextEncoder().encode(text.repeat(2)), "model/stl");
  expect(modelParts(model)[0]!.triangles).toHaveLength(18);
});

/** A box from -1 to 1, read back from an STL. */
async function box() {
  const text = new STLExporter().parse(new Mesh(new BoxGeometry(2, 2, 2)));
  return readModel(new TextEncoder().encode(text), "model/stl");
}

it("outlines a cut where it crosses the surface, and nowhere past the model", async () => {
  const parts = modelParts(await box());
  const outline = cutOutline(parts, { axis: 2, at: 0.5, above: false });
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
  expect(cutOutline(parts, { axis: 2, at: 3, above: false })).toEqual([]);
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

it("outlines and pins every copy of a repeated part, turned ones too", () => {
  const material = new MeshBasicMaterial({ side: DoubleSide });
  const copies = new InstancedMesh(new BoxGeometry(2, 2, 2), material, 3);
  const turned = new Matrix4().makeRotationX(Math.PI).setPosition(20, 0, 0);
  copies.setMatrixAt(0, new Matrix4());
  copies.setMatrixAt(1, new Matrix4().makeTranslation(10, 0, 0));
  copies.setMatrixAt(2, turned);
  const parts = modelParts(copies);
  const outline = cutOutline(parts, { axis: 2, at: 0.5, above: false });
  const cut = cutPlane({ axis: 2, at: 0.5, above: false });
  for (const [copy, x] of [0, 10, 20].entries()) {
    const one = outline.slice(copy * 48, copy * 48 + 48).filter((_, i) => i % 3 === 0);
    expect([Math.min(...one), Math.max(...one)]).toEqual([x - 1, x + 1]);
    const down = new Raycaster(new Vector3(x + 0.2, 0.1, 5), new Vector3(0, 0, -1));
    expect(hitModel(copies, down, cut)?.z).toBeCloseTo(0.5);
  }
  expect(outline).toHaveLength(3 * 48);
  expect(cutOutline(parts, { axis: 0, at: 10, above: false })).toHaveLength(48);
});
