import type { Material, Mesh, Object3D, Raycaster } from "three";
import {
  Box3,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  LoadingManager,
  Matrix3,
  Matrix4,
  MeshStandardMaterial,
  Plane,
  Points,
  PointsMaterial,
  SkinnedMesh,
  TextureLoader,
  Mesh as ThreeMesh,
  Vector3,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

/** Parsing blocks the page, so a larger file is only offered as a download. */
export const MODEL_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
/** Memory the numbers of any GLB may take; a large one may take 8 times its size. */
const GLB_NUMBERS_BYTES = 64 * 1024 * 1024;
const NUMBERS_IN = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
/** Corners of triangles a model may draw: a small file can ask for far more by repeating itself. */
const MAX_CORNERS = 30_000_000;
/** What a part, and each further copy of one, costs beside its corners in memory and time. */
const PART_CORNERS = 1000;
const COPY_CORNERS = 10;

/** The file is whole, but showing it could freeze the page. */
export class ModelTooLargeError extends Error {}

/** What a GLB says it holds, as far as its size goes. */
type GltfJson = {
  accessors?: { count: number; type: keyof typeof NUMBERS_IN }[];
  meshes?: {
    primitives: {
      attributes: Record<string, number>;
      indices?: number;
      targets?: Record<string, number>[];
    }[];
  }[];
  nodes?: {
    mesh?: number;
    extensions?: { EXT_mesh_gpu_instancing?: { attributes: Record<string, number> } };
  }[];
};

/** The model stays on one side of `at` along an axis (0 X, 1 Y, 2 Z): below it, or above it. */
export type ModelCut = { axis: 0 | 1 | 2; at: number; above: boolean };

export function meshesIn(model: Object3D): Mesh[] {
  const meshes: Mesh[] = [];
  model.traverse((part) => {
    if (part instanceof ThreeMesh) meshes.push(part);
  });
  return meshes;
}

/** Reads an STL. Its normals are often left at zero, so they are worked out from the triangles. */
function readStl(buffer: ArrayBuffer): BufferGeometry {
  const start = new TextDecoder().decode(buffer.slice(0, 9)).toLowerCase();
  const size = 84 + new DataView(buffer).getUint32(80, true) * 50;
  let geometry: BufferGeometry;
  // A binary file may start with "solid" too, but only text read as a count asks for this much.
  if (start.includes("solid") && size > buffer.byteLength) {
    // The loader's own text reader takes minutes over a file that leaves its facets open. A number
    // counts once something follows it, and a triangle once it has three corners.
    const corners = new TextDecoder()
      .decode(buffer)
      .matchAll(/vertex\s+([-+.\d]\S*)\s+([-+.\d]\S*)\s+([-+.\d]\S*)\s/gi);
    const points: number[] = [];
    for (const [, x, y, z] of corners) points.push(Number(x), Number(y), Number(z));
    points.length -= points.length % 9;
    geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(points, 3));
  } else {
    if (size > buffer.byteLength) throw new Error("STL cut short");
    geometry = new STLLoader().parse(buffer.slice(0, size));
  }
  geometry.computeVertexNormals();
  return geometry;
}

function checkCorners(corners: number) {
  if (!(corners <= MAX_CORNERS)) throw new ModelTooLargeError("Model draws too much");
}

/** Refuses a GLB that asks for much more than it holds, before anything is made of it. */
function checkGlb({ accessors = [], meshes = [], nodes = [] }: GltfJson, size: number) {
  const countOf = (accessor?: number) => Math.max(0, accessors[accessor!]?.count ?? 0);
  let numbers = 0;
  for (const { count, type } of accessors) numbers += Math.max(0, count) * NUMBERS_IN[type];
  if (!(numbers * 4 <= Math.max(GLB_NUMBERS_BYTES, size * 8)))
    throw new ModelTooLargeError("GLB count too large");
  let corners = 0;
  for (const { mesh, extensions } of nodes) {
    const [placed] = Object.values(extensions?.EXT_mesh_gpu_instancing?.attributes ?? {});
    const copies = placed === undefined ? 1 : countOf(placed);
    corners += PART_CORNERS;
    for (const { attributes, indices, targets = [] } of meshes[mesh!]?.primitives ?? []) {
      const drawn = countOf(indices ?? attributes.POSITION) * (1 + targets.length);
      corners += PART_CORNERS + copies * (drawn + COPY_CORNERS);
    }
  }
  checkCorners(corners);
}

/** Reads an OBJ. The loader turns a part with faces and lines into lines, so each is read alone. */
function readObj(text: string, plain: Material): Object3D {
  const joined = text.replace(/\\\r?\n/g, "");
  let corners = 0;
  for (const [line] of joined.matchAll(/^[ \t]*[fog].*$/gm))
    corners += /^\s*f/.test(line) ? Math.max(0, line.match(/\S+/g)!.length - 3) * 3 : PART_CORNERS;
  checkCorners(corners);
  const texts = ["f", "l", "p"]
    .filter((kind) => new RegExp(`^[ \\t]*${kind}[ \\t]`, "m").test(joined))
    .map((kind) => joined.replace(new RegExp(`^[ \\t]*(?!${kind}[ \\t])[flp].*$`, "gm"), ""));
  const model = new Group();
  // A file of bare points has none of the three.
  for (const one of texts.length ? texts : [joined]) model.add(new OBJLoader().parse(one));
  const line = new LineBasicMaterial({ color: 0x66738f });
  const dot = new PointsMaterial({ color: 0x66738f, size: 3, sizeAttenuation: false });
  model.traverse((part) => {
    if (part instanceof ThreeMesh) part.material = plain;
    else if (part instanceof LineSegments) part.material = line;
    else if (part instanceof Points) part.material = dot;
  });
  return model;
}

/** Reads a model file. Nothing a file names outside itself is ever fetched. */
export async function readModel(bytes: Uint8Array, mimeType: string): Promise<Object3D> {
  if (bytes.byteLength > MODEL_PREVIEW_MAX_BYTES)
    throw new ModelTooLargeError("Model too large to preview");
  const buffer = new Uint8Array(bytes).buffer;
  if (mimeType === "model/gltf-binary") {
    const manager = new LoadingManager();
    manager.setURLModifier((url) => (/^(?:blob|data):/.test(url) ? url : "data:,"));
    const loader = new GLTFLoader(manager);
    // The default reads embedded pictures with fetch, which the app's content policy refuses.
    loader.register((parser) => {
      checkGlb(parser.json, bytes.length);
      parser.textureLoader = new TextureLoader(manager);
      return { name: "embedded-pictures" };
    });
    return (await loader.parseAsync(buffer, "")).scene;
  }
  const plain = new MeshStandardMaterial({ color: 0x8794ae, roughness: 0.8 });
  if (mimeType === "model/stl") return new ThreeMesh(readStl(buffer), plain);
  return readObj(new TextDecoder().decode(buffer), plain);
}

/** A mesh with its triangles in its own space, nine numbers each, and the box around them. */
type ModelPart = { mesh: Mesh; triangles: Float32Array; box: Box3 };

export function modelParts(model: Object3D): ModelPart[] {
  model.updateMatrixWorld(true);
  const read = new Map<Mesh | BufferGeometry, Omit<ModelPart, "mesh">>();
  return meshesIn(model).map((mesh) => {
    // A shape used again is read once, unless bones or blend shapes bend each use its own way.
    const bends = mesh instanceof SkinnedMesh || mesh.morphTargetInfluences;
    const shape = bends ? mesh : mesh.geometry;
    let part = read.get(shape);
    if (!part) {
      const { index, attributes } = mesh.geometry;
      const corners = index?.count ?? attributes.position!.count;
      const triangles = new Float32Array((corners - (corners % 3)) * 3);
      const point = new Vector3();
      for (let corner = 0; corner * 3 < triangles.length; corner += 1)
        mesh
          .getVertexPosition(index ? index.getX(corner) : corner, point)
          .toArray(triangles, corner * 3);
      part = { triangles, box: new Box3().setFromArray(triangles) };
      read.set(shape, part);
    }
    return { mesh, ...part };
  });
}

/** Where a mesh, or one copy of a mesh drawn many times, stands in the scene. */
function placeOf(mesh: Object3D, copy: number, place: Matrix4): Matrix4 {
  if (!(mesh instanceof InstancedMesh)) return place.copy(mesh.matrixWorld);
  mesh.getMatrixAt(copy, place);
  return place.premultiply(mesh.matrixWorld);
}

export function cutPlane({ axis, at, above }: ModelCut): Plane {
  const side = above ? 1 : -1;
  return new Plane(new Vector3().setComponent(axis, side), -side * at);
}

/** The line segments where the cut crosses the model's surface, six numbers each. */
export function cutOutline(parts: ModelPart[], { axis, at }: ModelCut): number[] {
  const outline: number[] = [];
  const place = new Matrix4();
  const bounds = new Box3();
  const point = new Vector3();
  const heights = [0, 0, 0];
  for (const { mesh, triangles, box } of parts) {
    const copies = mesh instanceof InstancedMesh ? mesh.count : 1;
    for (let copy = 0; copy < copies; copy += 1) {
      bounds.copy(box).applyMatrix4(placeOf(mesh, copy, place));
      if (bounds.min.getComponent(axis) > at || bounds.max.getComponent(axis) < at) continue;
      // Only this row of the matrix is needed to tell how far a corner stands from the cut.
      const x = place.elements[axis]!;
      const y = place.elements[axis + 4]!;
      const z = place.elements[axis + 8]!;
      const offset = place.elements[axis + 12]! - at;
      for (let start = 0; start < triangles.length; start += 9) {
        for (let corner = 0; corner < 3; corner += 1) {
          const from = start + corner * 3;
          heights[corner] =
            x * triangles[from]! + y * triangles[from + 1]! + z * triangles[from + 2]! + offset;
        }
        for (let corner = 0; corner < 3; corner += 1) {
          const next = (corner + 1) % 3;
          const before = heights[corner]!;
          const after = heights[next]!;
          if (before < 0 === after < 0) continue;
          const share = before / (before - after);
          for (let part = 0; part < 3; part += 1) {
            const value = triangles[start + corner * 3 + part]!;
            const end = triangles[start + next * 3 + part]!;
            point.setComponent(part, value + (end - value) * share);
          }
          point.applyMatrix4(place);
          outline.push(point.x, point.y, point.z);
        }
      }
    }
  }
  return outline;
}

/** Where a ray first meets what is visible: the kept surface, or the face the cut opened. */
export function hitModel(model: Object3D, caster: Raycaster, plane: Plane | null): Vector3 | null {
  const hit = caster
    .intersectObject(model)
    .find(({ point }) => !plane || plane.distanceToPoint(point) >= 0);
  // Lines and points have no face, and no inside to cut open.
  if (!hit?.face || !plane) return hit?.point ?? null;
  const normal = hit.face.normal.applyNormalMatrix(
    new Matrix3().getNormalMatrix(placeOf(hit.object, hit.instanceId ?? 0, new Matrix4())),
  );
  // A surface first met from behind was reached through the solid, so the ray entered at the cut.
  const entry =
    normal.dot(caster.ray.direction) > 0 ? caster.ray.intersectPlane(plane, new Vector3()) : null;
  return entry && caster.ray.origin.distanceTo(entry) < hit.distance ? entry : hit.point;
}
