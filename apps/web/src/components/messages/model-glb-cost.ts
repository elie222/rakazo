import type { Glb } from "./model-glb";
import { COPIES, FLOAT, LIGHTS, NUMBERS_IN } from "./model-glb";

/** A part, and each copy of one, beside its corners. Without a graphics card each is slow to draw. */
const PART_COST = 400;
const COPY_COST = 80;
/** A bone of a part. Each copy of the part has a list of its own, and so has the graphics card. */
const BONE_COST = 2;
const LIGHT_COST = 1_000;
const BYTES_PER_CORNER = 4;
/** A picture beside its bytes and pixels, however small: the browser opens each on its own. */
const PICTURE_COST = 5_000;
/** Data a GLB may unpack to for each of its own bytes, before the rest counts as made up. */
const GLB_UNPACKS = 8;
/** From here up a GLB's corners are strips and fans, which make a triangle of each corner. */
const GLB_STRIP = 5;

/** Pays for what the loader makes of a GLB: once for each time something is named. */
export function payForGlb(glb: Glb, size: number, pay: (cost: number) => void) {
  const { accessors, bufferViews, images, meshes, nodes, skins, textures } = glb;
  let bytes = 0;
  for (const view of bufferViews) bytes += view.byteLength;
  for (const image of images) {
    if (!image) continue;
    pay(PICTURE_COST);
    if ("bufferView" in image) bytes += bufferViews[image.bufferView]!.byteLength;
  }
  for (const texture of textures) {
    if (!texture) continue;
    pay(PART_COST);
    // The loader looks a picture up by its whole address.
    const image = images[texture.source]!;
    if ("uri" in image) bytes += image.uri.length;
  }
  const rows = new Set<string>();
  for (const accessor of accessors) {
    const { bufferView, byteOffset = 0, componentType, count, sparse, type } = accessor;
    const stride = bufferViews[bufferView!]?.byteStride;
    bytes += (count + (sparse?.count ?? 0)) * NUMBERS_IN[type] * 4;
    if (!stride) continue;
    // Lists that lie between each other share one copy of all that is between their first and last.
    const row = [bufferView, componentType, Math.floor(byteOffset / stride), count].join();
    if (!rows.has(row)) bytes += count * stride;
    rows.add(row);
  }
  pay((bytes - size * GLB_UNPACKS) / BYTES_PER_CORNER);

  const payForNode = (index: number) => {
    const node = nodes[index]!;
    const { mesh, extensions, skin, weights = [] } = node;
    const lists = extensions?.[COPIES]?.attributes ?? {};
    const [placed] = Object.values(lists);
    const copies = placed === undefined ? 1 : Math.max(1, accessors[placed]!.count);
    // The colors of the copies are kept anew for each part, with all that lies between them.
    const { bufferView } = accessors[lists._COLOR_0!] ?? {};
    const { byteStride = 0 } = bufferViews[bufferView!] ?? {};
    const { primitives = [], weights: usual = [] } = meshes[mesh!] ?? {};
    const { joints = [] } = skins[skin!] ?? {};
    pay(PART_COST + (extensions?.[LIGHTS] ? LIGHT_COST : 0));
    for (const { attributes, indices, mode = 0, targets = [] } of primitives) {
      const points = accessors[attributes.POSITION!]!.count;
      // Bones and blend shapes go over all points a part names, drawn or not.
      const bends = targets.length + ("JOINTS_0" in attributes ? 1 : 0);
      const drawn =
        (indices === undefined ? points : accessors[indices]!.count) * (mode >= GLB_STRIP ? 3 : 1);
      pay(PART_COST + bends * (COPY_COST + points) + usual.length + weights.length);
      pay(joints.length * BONE_COST);
      pay(copies * (COPY_COST + byteStride / BYTES_PER_CORNER + drawn * (1 + bends)));
      // Graphics cards read no three small whole numbers, so each part has all of them converted.
      for (const one of Object.values(attributes)) {
        const { componentType, count, type } = accessors[one]!;
        if (type === "VEC3" && componentType !== FLOAT) pay(count);
      }
    }
    return node;
  };
  // Followed from the scene, because a node named twice is built twice.
  const waiting = [...glb.scenes[0]!.nodes];
  const bound = new Set<number>();
  for (const index of waiting) {
    const { children = [], skin } = payForNode(index);
    // One node with a million children may itself be named a thousand times.
    pay(children.length);
    for (const child of children) waiting.push(child);
    if (skin === undefined || bound.has(skin)) continue;
    bound.add(skin);
    for (const joint of skins[skin]!.joints) payForNode(joint);
  }
}
