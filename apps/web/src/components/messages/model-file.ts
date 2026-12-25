import type { BufferGeometry, Mesh, Object3D, Raycaster } from "three";
import {
  LoadingManager,
  Matrix3,
  MeshStandardMaterial,
  Plane,
  TextureLoader,
  Mesh as ThreeMesh,
  Vector3,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

/** The model stays on one side of `at` along an axis (0 X, 1 Y, 2 Z): below it, or above it. */
export type ModelCut = { axis: 0 | 1 | 2; at: number; above: boolean };

export function meshesIn(model: Object3D): Mesh[] {
  const meshes: Mesh[] = [];
  model.traverse((part) => {
    if (part instanceof ThreeMesh) meshes.push(part);
  });
  return meshes;
}

/** Reads an STL. The loader needs minutes for text whose blocks never close, so that is refused. */
function readStl(buffer: ArrayBuffer): BufferGeometry {
  const size = 84 + new DataView(buffer).getUint32(80, true) * 50;
  // As the loader tells them apart: some binary files start with "solid" too.
  const start = new TextDecoder().decode(buffer.slice(0, 9));
  if (size === buffer.byteLength || !start.includes("solid")) {
    if (size > buffer.byteLength) throw new Error("STL cut short");
    return new STLLoader().parse(buffer);
  }
  const text = new TextDecoder().decode(buffer);
  const solids = text.split("endsolid");
  const rest = solids.pop()!;
  if (
    /[\r\n][ \t]*solid/.test(rest) ||
    solids.some((solid) => solid.includes("facet", solid.lastIndexOf("endfacet") + 8))
  )
    throw new Error("STL block never closed");
  // What follows the last solid is only its name, which may hold "solid" itself.
  return new STLLoader().parse(text.slice(0, text.length - rest.length));
}

/** Reads a model file. Nothing a file names outside itself is ever fetched. */
export async function readModel(bytes: Uint8Array, mimeType: string): Promise<Object3D> {
  const buffer = new Uint8Array(bytes).buffer;
  if (mimeType === "model/gltf-binary") {
    const manager = new LoadingManager();
    manager.setURLModifier((url) => (/^(?:blob|data):/.test(url) ? url : "data:,"));
    const loader = new GLTFLoader(manager);
    // The default reads embedded pictures with fetch, which the app's content policy refuses.
    loader.register((parser) => {
      // Points the file does not hold are still given memory, as many as it declares.
      for (const { bufferView, count } of parser.json.accessors ?? [])
        if (bufferView === undefined && count > bytes.length)
          throw new Error("GLB count too large");
      parser.textureLoader = new TextureLoader(manager);
      return { name: "embedded-pictures" };
    });
    return (await loader.parseAsync(buffer, "")).scene;
  }
  const geometry = readStl(buffer);
  // The normals in an STL are often left at zero, so they are worked out from the triangles.
  geometry.computeVertexNormals();
  return new ThreeMesh(geometry, new MeshStandardMaterial({ color: 0x8794ae, roughness: 0.8 }));
}

/** Every triangle where it stands in the scene, nine numbers each. */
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
    for (let corner = 0; corner < corners; corner += 1) {
      mesh.getVertexPosition(index ? index.getX(corner) : corner, point);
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
export function hitModel(model: Object3D, caster: Raycaster, plane: Plane | null): Vector3 | null {
  const hit = caster
    .intersectObjects(meshesIn(model), false)
    .find(({ point }) => !plane || plane.distanceToPoint(point) >= 0);
  if (!hit || !plane) return hit?.point ?? null;
  const normal = hit.face!.normal.applyNormalMatrix(
    new Matrix3().getNormalMatrix(hit.object.matrixWorld),
  );
  // A surface first met from behind was reached through the solid, so the ray entered at the cut.
  const entry =
    normal.dot(caster.ray.direction) > 0 ? caster.ray.intersectPlane(plane, new Vector3()) : null;
  return entry && caster.ray.origin.distanceTo(entry) < hit.distance ? entry : hit.point;
}
