import type { BufferAttribute, Material, Mesh, Object3D, Raycaster } from "three";
import {
  Box3,
  BufferGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  Light,
  Line,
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
  Sphere,
  Texture,
  TextureLoader,
  Mesh as ThreeMesh,
  Triangle,
  Vector3,
} from "three";
import type { GLTFParser } from "three/addons/loaders/GLTFLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { keepShown } from "./model-glb";
import { payForGlb } from "./model-glb-cost";

/** Parsing blocks the page, so a larger file is only offered as a download. */
export const MODEL_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
/**
 * What a model may cost to show, whatever its format. The unit is one corner of a triangle, about
 * 100 bytes with its share of a cut; everything else a file asks for is weighed against that.
 */
const MAX_COST = 15_000_000;
/** The OBJ loader keeps its numbers in plain lists before it packs them. */
const OBJ_CORNER_COST = 3;
const PIXELS_PER_CORNER = 15;
/** A program the graphics card must build. Real files need up to 29, and 40 fit. */
const KIND_COST = 375_000;
/** Points a part goes over between the first and last it names, for each corner that costs as much. */
const REACH_PER_CORNER = 50;
/** Times a model's surface may cover its size squared. Sound files stay below 25. */
const MOST_LAYERS = 400;
/** How wide a line is painted, against the size of the model it belongs to. */
const LINE_WIDTH = 1 / 200;

/** Lights every spot of a model is reckoned with; past the strongest, more are hardly seen. */
const MOST_LIGHTS = 8;
/** How brightly a file's own lights may shine on a model together. */
const BRIGHTEST = 2.4;

/** The file is whole, but showing it could freeze the page. */
export class ModelTooLargeError extends Error {}

/** Takes the cost of one thing after another, and refuses the model once it is too much. */
function newBudget() {
  let left = MAX_COST;
  return (cost: number) => {
    left -= Math.max(0, cost);
    if (!(left >= 0)) throw new ModelTooLargeError("Model costs too much to show");
  };
}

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
function readStl(buffer: ArrayBuffer, plain: Material): Mesh {
  const start = new TextDecoder().decode(buffer.slice(0, 9)).toLowerCase();
  const size = 84 + new DataView(buffer).getUint32(80, true) * 50;
  const mesh = new ThreeMesh(new BufferGeometry(), plain);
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
    // Far from zero, single precision is too coarse, so the points count from the first of them.
    mesh.position.fromArray(points);
    mesh.updateMatrixWorld();
    const near = points.map((value, index) => value - points[index % 3]!);
    mesh.geometry.setAttribute("position", new Float32BufferAttribute(near, 3));
  } else {
    if (size > buffer.byteLength) throw new Error("STL cut short");
    mesh.geometry = new STLLoader().parse(buffer.slice(0, size));
  }
  mesh.geometry.computeVertexNormals();
  return mesh;
}

/**
 * Reads an OBJ. All of it is drawn plain, so only its points and what they draw are handed to the
 * loader; it turns faces and lines of one part into lines, so each kind is read alone.
 */
function readObj(text: string, plain: Material, pay: (cost: number) => void): Object3D {
  const model = new Group();
  const texts: Record<string, string[]> = { f: [], l: [], p: [] };
  const drawn = new Set<string>();
  let origin: number[] | undefined;
  for (const line of text.replace(/\\\r?\n/g, "").split("\n")) {
    const words = line.match(/\S+/g) ?? [];
    const kind = words[0]!;
    if (kind === "v") {
      // Kept once for each kind.
      pay(3 * OBJ_CORNER_COST);
      // Far from zero, single precision is too coarse, so the points count from the first of them.
      const point = words.slice(1, 4).map(Number.parseFloat);
      origin ??= point;
      const near = `v ${point.map((value, axis) => value - origin![axis]!).join(" ")}`;
      for (const lines of Object.values(texts)) lines.push(near);
    } else if (kind === "vn") {
      pay(OBJ_CORNER_COST);
      texts.f!.push(line);
    } else if (Object.hasOwn(texts, kind)) {
      const points = words.length - 1;
      const corners = { f: (points - 2) * 3, l: (points - 1) * 2, p: points }[kind]!;
      pay(corners * OBJ_CORNER_COST);
      texts[kind]!.push(line);
      drawn.add(kind);
    }
  }
  model.position.fromArray(origin ?? [0, 0, 0]);
  // A file of bare points draws nothing by name, and the loader then shows the points.
  for (const kind of drawn.size ? drawn : ["p"])
    model.add(new OBJLoader().parse(texts[kind]!.join("\n")));
  const line = new LineBasicMaterial({ color: 0x66738f });
  const dot = new PointsMaterial({ color: 0x66738f, size: 3, sizeAttenuation: false });
  model.traverse((part) => {
    if (part instanceof ThreeMesh) part.material = plain;
    else if (part instanceof LineSegments) part.material = line;
    else if (part instanceof Points) part.material = dot;
  });
  return model;
}

type Shape = Mesh | Line | Points;
export const isShape = (part: Object3D): part is Shape =>
  part instanceof ThreeMesh || part instanceof Line || part instanceof Points;

/**
 * A shape of each kind in a model: every mix of effects, pictures and lists of points needs a program
 * of its own on the graphics card.
 */
export function shapesByKind(model: Object3D): Shape[] {
  const kinds = new Map<string, Shape>();
  model.traverse((part) => {
    if (!isShape(part)) return;
    const { attributes, morphAttributes } = part.geometry;
    const material = part.material as Material;
    // An effect is on or off, and a picture is there or not; how strong or which one is no matter.
    const looks = Object.entries(material).map(([name, value]) => {
      if (value instanceof Texture) return name + value.channel;
      return typeof value === "number" ? value > 0 : value === true;
    });
    const points = [attributes, morphAttributes].map((lists) => Object.keys(lists).sort());
    const copies = part instanceof InstancedMesh && `copies ${part.instanceColor !== null}`;
    const bends = part.morphTargetInfluences?.length;
    kinds.set(
      `${part.type} ${material.type} ${points} ${attributes.color?.itemSize} ${copies} ${bends} ${looks}`,
      part,
    );
  });
  return [...kinds.values()];
}

/** Pays for all the points each part goes over, from the first its corners name to the last. */
function payForReach(model: Object3D, pay: (cost: number) => void) {
  const reaches = new Map<BufferAttribute, number>();
  model.traverse((part) => {
    if (!isShape(part) || !part.geometry.index) return;
    const { index } = part.geometry;
    let reach = reaches.get(index);
    if (reach === undefined) {
      let first = Infinity;
      let last = 0;
      for (const point of index.array) {
        first = Math.min(first, point);
        last = Math.max(last, point);
      }
      reach = last - first;
      reaches.set(index, reach);
    }
    pay(reach / REACH_PER_CORNER);
  });
}

/** Reads a model file. Nothing a file names outside itself is ever fetched. */
export async function readModel(bytes: Uint8Array, mimeType: string): Promise<Object3D> {
  if (bytes.byteLength > MODEL_PREVIEW_MAX_BYTES)
    throw new ModelTooLargeError("Model too large to preview");
  const buffer = new Uint8Array(bytes).buffer;
  const pay = newBudget();
  if (mimeType === "model/gltf-binary") {
    const manager = new LoadingManager();
    manager.setURLModifier((url) => (/^(?:blob|data):/.test(url) ? url : "data:,"));
    const loader = new GLTFLoader(manager);
    // The default reads embedded pictures with fetch, which the app's content policy refuses.
    loader.register((parser) => {
      payForGlb(keepShown(parser.json, bytes.length), bytes.length, pay);
      parser.textureLoader = new TextureLoader(manager);
      return { name: "embedded-pictures" };
    });
    const { scene, parser } = await loader.parseAsync(buffer, "");
    // A picture tells its size once it is loaded, and takes its memory only when it is drawn.
    const { textureCache } = parser as GLTFParser & {
      textureCache: Record<string, Promise<Texture<HTMLImageElement> | null>>;
    };
    for (const texture of await Promise.all(Object.values(textureCache)))
      if (texture) pay((texture.image.width * texture.image.height) / PIXELS_PER_CORNER);
    pay(shapesByKind(scene).length * KIND_COST);
    payForReach(scene, pay);
    return scene;
  }
  const plain = new MeshStandardMaterial({ color: 0x8794ae, roughness: 0.8 });
  // An STL holds every corner it draws, so its size alone keeps it within the budget.
  if (mimeType === "model/stl") return readStl(buffer, plain);
  return readObj(new TextDecoder().decode(buffer), plain, pay);
}

/** A mesh with its triangles in its own space, nine numbers each, and the box around them. */
type ModelPart = { mesh: Mesh; triangles: Float32Array; box: Box3 };

/** The corners a part draws, three numbers each, and the box around them. */
function readCorners(part: Shape, corners: number) {
  const { index, attributes } = part.geometry;
  const numbers = new Float32Array(corners * 3);
  const point = new Vector3();
  for (let corner = 0; corner < corners; corner += 1) {
    const from = index ? index.getX(corner) : corner;
    if (part instanceof ThreeMesh) part.getVertexPosition(from, point);
    else point.fromBufferAttribute(attributes.position!, from);
    point.toArray(numbers, corner * 3);
  }
  return { numbers, box: new Box3().setFromArray(numbers) };
}

const cornersOf = ({ geometry: { index, attributes } }: Shape) =>
  index?.count ?? attributes.position!.count;

/**
 * Has three.js find a part by the box around what it draws. Left to itself it goes over every point
 * the part names, which may be the points of the whole model.
 */
function setBounds(shape: Mesh | BufferGeometry, box: Box3) {
  Object.assign(shape, { boundingBox: box, boundingSphere: box.getBoundingSphere(new Sphere()) });
}

export function modelParts(model: Object3D): ModelPart[] {
  model.updateMatrixWorld(true);
  const read = new Map<Mesh | BufferGeometry, Omit<ModelPart, "mesh">>();
  return meshesIn(model).map((mesh) => {
    // A shape used again is read once, unless bones or blend shapes bend each use its own way.
    const bends = mesh instanceof SkinnedMesh || mesh.morphTargetInfluences;
    const shape = bends ? mesh : mesh.geometry;
    let part = read.get(shape);
    if (!part) {
      const corners = cornersOf(mesh);
      const { numbers, box } = readCorners(mesh, corners - (corners % 3));
      part = { triangles: numbers, box };
      read.set(shape, part);
      setBounds(shape, box);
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

/** The box around all a model draws, copies, lines and points included. */
export function modelBounds(model: Object3D, parts: ModelPart[]): Box3 {
  const bounds = new Box3();
  const place = new Matrix4();
  const triangle = new Triangle();
  const three = [triangle.a, triangle.b, triangle.c];
  let surface = 0;
  let length = 0;
  const add = (part: Object3D, corners: Float32Array) => {
    const copies = part instanceof InstancedMesh ? part.count : 1;
    for (let copy = 0; copy < copies; copy += 1) {
      placeOf(part, copy, place);
      for (let corner = 0; corner * 3 < corners.length; corner += 1) {
        const point = three[corner % 3]!;
        bounds.expandByPoint(point.fromArray(corners, corner * 3).applyMatrix4(place));
        if (part instanceof ThreeMesh) {
          if (point === triangle.c) surface += triangle.getArea();
        } else if (part instanceof LineSegments ? corner % 2 : part instanceof Line && corner)
          length += point.distanceTo(three[(corner + 2) % 3]!);
      }
    }
  };
  for (const { mesh, triangles } of parts) add(mesh, triangles);
  model.traverse((part) => {
    if (!(part instanceof Line || part instanceof Points)) return;
    const { numbers, box } = readCorners(part, cornersOf(part));
    setBounds(part.geometry, box);
    add(part, numbers);
  });
  // Every layer of a surface is painted in full, so a small file can still take minutes to draw.
  const { radius } = bounds.getBoundingSphere(new Sphere());
  if (surface + length * radius * LINE_WIDTH > MOST_LAYERS * radius ** 2)
    throw new ModelTooLargeError("Model covers itself too often");
  return bounds;
}

/**
 * Fits the lights a file brings to the viewer's own. Files give them in the brightness of real lamps
 * and suns, which would burn the model white, so all are dimmed alike until the model takes them.
 */
export function fitLights(model: Object3D, { center, radius }: Sphere) {
  const lights: { light: Light; shine: number }[] = [];
  model.traverse((part) => {
    if (!(part instanceof Light)) return;
    const place = new Vector3().setFromMatrixPosition(part.matrixWorld);
    const away = Math.max(radius, place.distanceTo(center));
    const shine = part.intensity / (part instanceof DirectionalLight ? 1 : away ** 2);
    lights.push({ light: part, shine });
  });
  lights.sort((one, other) => other.shine - one.shine);
  const all = lights.reduce((sum, { shine }) => sum + shine, 0);
  for (const [index, { light }] of lights.entries()) {
    light.intensity *= Math.min(1, BRIGHTEST / all);
    if (index >= MOST_LIGHTS) light.layers.disableAll();
  }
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
