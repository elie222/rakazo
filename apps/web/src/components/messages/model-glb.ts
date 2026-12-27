/** A part, and each copy of one, beside its corners. Without a graphics card each is slow to draw. */
const PART_COST = 400;
const COPY_COST = 80;
const BYTES_PER_CORNER = 4;
/** A picture beside its bytes and pixels, however small: the browser opens each on its own. */
const PICTURE_COST = 5_000;
/** Data a GLB may unpack to for each of its own bytes, before the rest counts as made up. */
const GLB_UNPACKS = 8;
const NUMBERS_IN = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
/** From here up a GLB's corners are strips and fans, which make a triangle of each corner. */
const GLB_STRIP = 5;
/** The pictures a GLB may hold. A drawing (SVG) is a program of its own, however small it is. */
const PICTURE = /^data:image\/(?:png|jpe?g|webp|avif)[;,]/i;

/** The names to keep of an object, or of each object in a list; `true` keeps a value as it is. */
type Shape = true | { [name: string]: Shape };

const named = (names: string): Shape =>
  Object.fromEntries(names.split(" ").map((name) => [name, true]));

/**
 * All that is drawn of a GLB. The loader copies notes, names and unknown extensions for each use of
 * a part, and builds lights, cameras and animations nobody sees, so it is not given them.
 */
const SHOWN: Shape = {
  scene: true,
  scenes: { nodes: true },
  nodes: {
    children: true,
    matrix: true,
    mesh: true,
    rotation: true,
    scale: true,
    skin: true,
    translation: true,
    weights: true,
    extensions: {
      EXT_mesh_gpu_instancing: { attributes: named("TRANSLATION ROTATION SCALE _COLOR_0") },
    },
  },
  meshes: {
    primitives: {
      attributes: named(
        "POSITION NORMAL TANGENT TEXCOORD_0 TEXCOORD_1 TEXCOORD_2 TEXCOORD_3 COLOR_0 JOINTS_0 WEIGHTS_0",
      ),
      indices: true,
      material: true,
      mode: true,
      targets: named("POSITION NORMAL COLOR_0"),
    },
    weights: true,
  },
  skins: named("inverseBindMatrices joints"),
  materials: {
    alphaCutoff: true,
    alphaMode: true,
    doubleSided: true,
    emissiveFactor: true,
    emissiveTexture: true,
    normalTexture: true,
    occlusionTexture: true,
    pbrMetallicRoughness: true,
    extensions: named(
      "EXT_materials_bump KHR_materials_anisotropy KHR_materials_clearcoat KHR_materials_diffuse_roughness KHR_materials_dispersion KHR_materials_emissive_strength KHR_materials_ior KHR_materials_iridescence KHR_materials_sheen KHR_materials_specular KHR_materials_transmission KHR_materials_unlit KHR_materials_volume",
    ),
  },
  textures: {
    sampler: true,
    source: true,
    extensions: named("EXT_texture_avif EXT_texture_webp KHR_texture_basisu"),
  },
  samplers: named("magFilter minFilter wrapS wrapT"),
  images: named("bufferView mimeType uri"),
  accessors: named("bufferView byteOffset componentType count max min normalized sparse type"),
  bufferViews: {
    buffer: true,
    byteLength: true,
    byteOffset: true,
    byteStride: true,
    // Not read, but named so that the loader refuses a file packed this way.
    extensions: named("EXT_meshopt_compression KHR_meshopt_compression"),
  },
  buffers: named("byteLength uri"),
};
/** Extensions the loader looks up in the file's own lists, to read them or to refuse the file. */
const LISTED = [
  "EXT_meshopt_compression",
  "KHR_draco_mesh_compression",
  "KHR_materials_unlit",
  "KHR_mesh_quantization",
  "KHR_meshopt_compression",
  "KHR_texture_basisu",
  "KHR_texture_transform",
];

function keep(value: unknown, shape: Shape): unknown {
  if (Array.isArray(value) && shape !== true) return value.map((one) => keep(one, shape));
  if (shape === true || typeof value !== "object" || !value) return value;
  const kept: Record<string, unknown> = {};
  for (const [name, inner] of Object.entries(shape)) {
    const found = (value as Record<string, unknown>)[name];
    if (found !== undefined) kept[name] = keep(found, inner);
  }
  return kept;
}

type GltfNode = {
  mesh?: number;
  children?: number[];
  weights?: number[];
  extensions?: { EXT_mesh_gpu_instancing?: { attributes: Record<string, number> } };
};

/** What a GLB says it holds, as far as its cost goes. */
type GltfJson = {
  accessors?: { count: number; type: keyof typeof NUMBERS_IN }[];
  bufferViews?: { byteLength: number }[];
  images?: { bufferView?: number; mimeType?: string; uri?: string }[];
  textures?: unknown[];
  meshes?: {
    primitives: {
      attributes: Record<string, number>;
      indices?: number;
      mode?: number;
      targets?: Record<string, number>[];
    }[];
    weights?: number[];
  }[];
  nodes?: GltfNode[];
  skins?: { joints: number[] }[];
  scene?: number;
  scenes?: { nodes?: number[] }[];
};

/** Leaves nothing in a GLB but what the viewer draws. */
export function keepShown(json: Record<string, unknown>): GltfJson {
  const shown = keep(json, SHOWN) as GltfJson;
  const { extensionsUsed: used, extensionsRequired: required } = json;
  for (const name of Object.keys(json)) delete json[name];
  return Object.assign(json, shown, {
    extensionsUsed: LISTED.filter((name) => (used as string[] | undefined)?.includes(name)),
    extensionsRequired: LISTED.filter((name) => (required as string[] | undefined)?.includes(name)),
    images: shown.images?.map((image) => {
      const { mimeType = "image/png", uri = `data:${mimeType},` } = image;
      return PICTURE.test(uri) ? { ...image, mimeType } : { uri: "data:," };
    }),
    scenes: [shown.scenes?.[shown.scene ?? 0] ?? {}],
    scene: 0,
  });
}

/** Pays for what a GLB asks for. */
export function payForGlb(json: GltfJson, size: number, pay: (cost: number) => void) {
  const {
    accessors = [],
    bufferViews = [],
    images = [],
    meshes = [],
    nodes = [],
    textures = [],
  } = json;
  pay(images.length * PICTURE_COST + textures.length * PART_COST);
  let bytes = 0;
  const addBytes = (count = 0) => {
    bytes += Math.max(0, count);
  };
  for (const { byteLength } of bufferViews) addBytes(byteLength);
  for (const { bufferView } of images) addBytes(bufferViews[bufferView!]?.byteLength);
  for (const { count, type } of accessors) addBytes(count * NUMBERS_IN[type] * 4);
  pay((bytes - size * GLB_UNPACKS) / BYTES_PER_CORNER);

  const countOf = (accessor?: number) => Math.max(0, accessors[accessor!]?.count ?? 0);
  const payForNode = ({ mesh, extensions, weights = [] }: GltfNode) => {
    const [placed] = Object.values(extensions?.EXT_mesh_gpu_instancing?.attributes ?? {});
    const copies = placed === undefined ? 1 : Math.max(1, countOf(placed));
    const { primitives = [], weights: usual = [] } = meshes[mesh!] ?? {};
    pay(PART_COST);
    for (const { attributes, indices, mode = 0, targets = [] } of primitives) {
      // Bones and blend shapes go over all points a part names, drawn or not.
      const bends = targets.length + ("JOINTS_0" in attributes ? 1 : 0);
      const drawn = countOf(indices ?? attributes.POSITION) * (mode >= GLB_STRIP ? 3 : 1);
      pay(PART_COST + bends * (1 + countOf(attributes.POSITION)));
      pay(copies * (COPY_COST + drawn * (1 + bends)));
      pay(usual.length);
      pay(weights.length);
    }
  };
  // Followed from the scene, because a node named twice is built twice.
  const waiting = [...(json.scenes?.[0]?.nodes ?? [])];
  for (const index of waiting) {
    payForNode(nodes[index]!);
    for (const child of nodes[index]!.children ?? []) waiting.push(child);
  }
  for (const { joints } of json.skins ?? []) for (const joint of joints) payForNode(nodes[joint]!);
}
