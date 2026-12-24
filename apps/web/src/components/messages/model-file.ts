import type { Mesh, Object3D, Ray } from "three";
import {
  LoadingManager,
  MeshStandardMaterial,
  Plane,
  TextureLoader,
  Mesh as ThreeMesh,
  Vector3,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

/** Parsing blocks the page, so a larger file is only offered as a download. */
export const MODEL_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

/** The model stays on one side of `at` along an axis (0 X, 1 Y, 2 Z): below it, or above it. */
export type ModelCut = { axis: 0 | 1 | 2; at: number; above: boolean };

export function meshesIn(model: Object3D): Mesh[] {
  const meshes: Mesh[] = [];
  model.traverse((part) => {
    if (part instanceof ThreeMesh) meshes.push(part);
  });
  return meshes;
}

/** Reads a model file. Nothing a file names outside itself is ever fetched. */
export async function readModel(bytes: Uint8Array, mimeType: string): Promise<Object3D> {
  if (bytes.byteLength > MODEL_PREVIEW_MAX_BYTES) throw new Error("Model too large to preview");
  const buffer = new Uint8Array(bytes).buffer;
  if (mimeType === "model/gltf-binary") {
    const manager = new LoadingManager();
    manager.setURLModifier((url) => (/^(?:blob|data):/.test(url) ? url : "data:,"));
    const loader = new GLTFLoader(manager);
    // The default reads embedded pictures with fetch, which the app's content policy refuses.
    loader.register((parser) => {
      parser.textureLoader = new TextureLoader(manager);
      return { name: "embedded-pictures" };
    });
    return (await loader.parseAsync(buffer, "")).scene;
  }
  const plain = new MeshStandardMaterial({ color: 0x8794ae, roughness: 0.8 });
  if (mimeType === "model/stl") return new ThreeMesh(new STLLoader().parse(buffer), plain);
  const model = new OBJLoader().parse(new TextDecoder().decode(buffer));
  for (const mesh of meshesIn(model)) mesh.material = plain;
  return model;
}

/** Every triangle where it stands in the scene, nine numbers each, wound to face outwards. */
export function modelTriangles(model: Object3D): Float32Array {
  model.updateMatrixWorld(true);
  const parts = meshesIn(model).map((mesh) => {
    const { index, attributes } = mesh.geometry;
    const corners = index?.count ?? attributes.position!.count;
    return { mesh, index, corners: corners - (corners % 3) };
  });
  const triangles = new Float32Array(parts.reduce((sum, { corners }) => sum + corners * 3, 0));
  const point = new Vector3();
  let offset = 0;
  for (const { mesh, index, corners } of parts) {
    const mirrored = mesh.matrixWorld.determinant() < 0;
    for (let corner = 0; corner < corners; corner += 1) {
      const turned = mirrored ? corner - (corner % 3) + (2 - (corner % 3)) : corner;
      mesh.getVertexPosition(index ? index.getX(turned) : turned, point);
      point.applyMatrix4(mesh.matrixWorld).toArray(triangles, offset);
      offset += 3;
    }
  }
  return triangles;
}

export function cutPlane({ axis, at, above }: ModelCut): Plane {
  const side = above ? 1 : -1;
  return new Plane(new Vector3().setComponent(axis, side), -side * at);
}

/** The line segments where the cut crosses the model's surface, six numbers each. */
export function cutOutline(triangles: Float32Array, { axis, at }: ModelCut): number[] {
  const outline: number[] = [];
  for (let start = 0; start < triangles.length; start += 9) {
    for (let corner = 0; corner < 9; corner += 3) {
      const from = start + corner;
      const to = start + ((corner + 3) % 9);
      const before = triangles[from + axis]! - at;
      const after = triangles[to + axis]! - at;
      if (before < 0 === after < 0) continue;
      const share = before / (before - after);
      for (let part = 0; part < 3; part += 1) {
        const value = triangles[from + part]!;
        outline.push(value + (triangles[to + part]! - value) * share);
      }
    }
  }
  return outline;
}

/** Where a ray first meets what is visible: the kept surface, or the face the cut opened. */
export function hitModel(triangles: Float32Array, ray: Ray, plane: Plane | null): Vector3 | null {
  const [a, b, c, point, normal] = Array.from({ length: 5 }, () => new Vector3()) as [
    Vector3,
    Vector3,
    Vector3,
    Vector3,
    Vector3,
  ];
  let nearest: Vector3 | null = null;
  let distance = Number.POSITIVE_INFINITY;
  let fromInside = false;
  for (let start = 0; start < triangles.length; start += 9) {
    a.fromArray(triangles, start);
    b.fromArray(triangles, start + 3);
    c.fromArray(triangles, start + 6);
    if (!ray.intersectTriangle(a, b, c, false, point)) continue;
    const away = ray.origin.distanceTo(point);
    if (away >= distance || (plane && plane.distanceToPoint(point) < 0)) continue;
    distance = away;
    nearest = point.clone();
    fromInside = normal.subVectors(b, a).cross(c.sub(a)).dot(ray.direction) > 0;
  }
  // A surface first met from behind was reached through the solid, so the ray entered at the cut.
  const entry = fromInside && plane ? ray.intersectPlane(plane, new Vector3()) : null;
  return entry && ray.origin.distanceTo(entry) < distance ? entry : nearest;
}
