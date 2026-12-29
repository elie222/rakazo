/** Ways of packing a GLB that are not read here. */
const DRACO = "KHR_draco_mesh_compression";
const PACKED = ["EXT_meshopt_compression", "KHR_meshopt_compression", "KHR_texture_basisu"];
/**
 * The pictures a GLB may hold. A drawing (SVG) is a program of its own, however small it is. An
 * address has one comma; the loader looks at all that follows a comma again for each further one.
 */
const PICTURE = /^data:image\/(?:png|jpe?g|webp|avif)(?:;[^,]*)?,[^,]*$/i;
export const LIGHTS = "KHR_lights_punctual";
export const COPIES = "EXT_mesh_gpu_instancing";
export const NUMBERS_IN = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
export const FLOAT = 5126;
const BYTES_IN = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, [FLOAT]: 4 };
const INDEX_TYPES = [5121, 5123, 5125];

type Accessor = {
  bufferView?: number;
  byteOffset?: number;
  componentType: keyof typeof BYTES_IN;
  count: number;
  sparse?: { count: number };
  type: keyof typeof NUMBERS_IN;
};
type BufferView = { byteLength: number; byteOffset?: number; byteStride?: number };
type Picture = { bufferView: number } | { uri: string };
type Named = Record<string, number>;
type Lists = Record<string, unknown>;
type Primitive = { attributes: Named; indices?: number; mode?: number; targets?: Named[] };
type GltfNode = {
  children?: number[];
  extensions?: { [COPIES]?: { attributes: Named }; [LIGHTS]?: object };
  mesh?: number;
  skin?: number;
  weights?: number[];
};
/** What is drawn of a GLB. A wrong picture leaves a gap, and nothing that is kept names a gap. */
export type Glb = {
  accessors: Accessor[];
  bufferViews: BufferView[];
  images: (Picture | undefined)[];
  materials: unknown[];
  meshes: { primitives: Primitive[]; weights?: number[] }[];
  nodes: GltfNode[];
  scenes: { nodes: number[] }[];
  skins: { inverseBindMatrices?: number; joints: number[] }[];
  textures: ({ source: number } | undefined)[];
};

/**
 * Reads one value of a file: hands back what may be kept of it, or nothing when it is wrong. Unlike
 * zod it stops at the first wrong value, because a file can hold millions of them.
 */
type Kind = (value: unknown) => unknown;
type Kinds = Record<string, Kind>;

const is =
  (right: (value: unknown) => boolean): Kind =>
  (value) =>
    right(value) ? value : undefined;
const number = is(Number.isFinite);
const amount = is((value) => Number.isFinite(value) && (value as number) >= 0);
const whole = is((value) => Number.isSafeInteger(value) && (value as number) >= 0);
const flag = is((value) => typeof value === "boolean");
const oneOf = (...known: unknown[]) => is((value) => known.includes(value));
const numbers = (...lengths: number[]) =>
  is(
    (value) =>
      Array.isArray(value) && lengths.includes(value.length) && value.every(Number.isFinite),
  );
/** The place in `list` of something that is there, and right for this use. */
const at = <T>(list: readonly T[], fits: (one: NonNullable<T>) => boolean = () => true) =>
  is((index) => {
    const one = Number.isInteger(index) ? list[index as number] : undefined;
    return one != null && fits(one);
  });
const listOf =
  (kind: Kind): Kind =>
  (value) => {
    if (!Array.isArray(value)) return undefined;
    const kept: unknown[] = [];
    for (const one of value) {
      const read = kind(one);
      if (read === undefined) return undefined;
      kept.push(read);
    }
    return kept;
  };
const each = (names: string, kind: Kind): Kinds =>
  Object.fromEntries(names.split(" ").map((name) => [name, kind]));
/**
 * An object of which only the named values are kept. One of `must` or `may` that is wrong makes the
 * whole wrong; one of `spare` is left out alone.
 */
const object = ({
  must = {},
  may = {},
  spare = {},
}: {
  must?: Kinds;
  may?: Kinds;
  spare?: Kinds;
}) => {
  const kinds = Object.entries({ ...must, ...may, ...spare });
  return (value: unknown) => {
    if (typeof value !== "object" || !value) return undefined;
    const kept: Record<string, unknown> = {};
    for (const [name, kind] of kinds) {
      const found = (value as Record<string, unknown>)[name];
      if (found === undefined && !(name in must)) continue;
      const read = kind(found);
      if (read !== undefined) kept[name] = read;
      else if (!(name in spare)) return undefined;
    }
    return kept;
  };
};

const bytesOf = ({ componentType, type }: Accessor) => BYTES_IN[componentType] * NUMBERS_IN[type];

const color = numbers(3, 4);
const light = object({
  must: { type: oneOf("directional", "point", "spot") },
  spare: {
    color: numbers(3),
    ...each("intensity range", amount),
    spot: object({ spare: each("innerConeAngle outerConeAngle", amount) }),
  },
});
const sampler = object({
  spare: {
    magFilter: oneOf(9728, 9729),
    minFilter: oneOf(9728, 9729, 9984, 9985, 9986, 9987),
    ...each("wrapS wrapT", oneOf(33071, 33648, 10497)),
  },
});

/** The effects a material may have, and the values of each, whose names tell what they hold. */
const EFFECTS = {
  EXT_materials_bump: "bumpFactor bumpTexture",
  KHR_materials_anisotropy: "anisotropyStrength anisotropyRotation anisotropyTexture",
  KHR_materials_clearcoat:
    "clearcoatFactor clearcoatRoughnessFactor clearcoatTexture clearcoatRoughnessTexture clearcoatNormalTexture",
  KHR_materials_diffuse_roughness: "diffuseRoughnessFactor diffuseRoughnessTexture",
  KHR_materials_dispersion: "dispersion",
  KHR_materials_emissive_strength: "emissiveStrength",
  KHR_materials_ior: "ior",
  KHR_materials_iridescence:
    "iridescenceFactor iridescenceIor iridescenceThicknessMinimum iridescenceThicknessMaximum iridescenceTexture iridescenceThicknessTexture",
  KHR_materials_sheen:
    "sheenColorFactor sheenRoughnessFactor sheenColorTexture sheenRoughnessTexture",
  KHR_materials_specular: "specularFactor specularColorFactor specularTexture specularColorTexture",
  KHR_materials_transmission: "transmissionFactor transmissionTexture",
  KHR_materials_unlit: "",
  KHR_materials_volume: "thicknessFactor attenuationDistance attenuationColor thicknessTexture",
};

function materialOf(textures: Glb["textures"]): Kind {
  const texCoord = oneOf(0, 1, 2, 3);
  const move = { ...each("offset scale", numbers(2)), rotation: number, texCoord };
  const texture = object({
    must: { index: at(textures) },
    spare: {
      ...each("scale strength", number),
      texCoord,
      extensions: object({ spare: { KHR_texture_transform: object({ spare: move }) } }),
    },
  });
  const look = (names: string) =>
    object({
      spare: Object.fromEntries(
        names
          .split(" ")
          .map((name) => [
            name,
            name.endsWith("Texture") ? texture : /Color|emissiveFactor/.test(name) ? color : number,
          ]),
      ),
    });
  const effects = Object.entries(EFFECTS).map(([name, values]) => [name, look(values)]);
  return object({
    spare: {
      alphaCutoff: number,
      alphaMode: oneOf("OPAQUE", "MASK", "BLEND"),
      doubleSided: flag,
      emissiveFactor: color,
      ...each("emissiveTexture normalTexture occlusionTexture", texture),
      pbrMetallicRoughness: look(
        "baseColorFactor baseColorTexture metallicFactor metallicRoughnessTexture roughnessFactor",
      ),
      extensions: object({ spare: Object.fromEntries(effects) }),
    },
  });
}

/**
 * Reads what is drawn of a GLB, and nothing else, value by value: the loader trusts all it is given,
 * and copies notes, names and unknown extensions for each use of a part. A wrong structure refuses
 * the file; a wrong picture, material or light is left out.
 */
function readShown(json: Lists, size: number) {
  const listed = (name: string, from: Lists | undefined = json): unknown[] => {
    const list = from[name];
    return Array.isArray(list) ? list : [];
  };
  const read = <T>(name: string, kind: Kind) => {
    const kept = listOf(kind)(listed(name));
    if (!kept) throw new Error(`GLB holds wrong ${name}`);
    return kept as T[];
  };
  const readSpare = <T>(name: string, kind: Kind, from?: Lists) =>
    listed(name, from).map(kind) as (T | undefined)[];

  // Only the data in the file itself can be read.
  const [first] = listed("buffers") as (Lists | undefined)[];
  const buffers = first?.uri === undefined ? [{}] : [];
  const bufferViews = read<BufferView>("bufferViews", (value) => {
    const one = object({
      must: { buffer: at(buffers), byteLength: whole },
      may: each("byteOffset byteStride", whole),
    })(value) as BufferView | undefined;
    return one && (one.byteOffset ?? 0) + one.byteLength <= size ? one : undefined;
  });
  const start = { bufferView: at(bufferViews) };
  const sparse = object({
    must: {
      count: whole,
      indices: object({
        must: { ...start, componentType: oneOf(...INDEX_TYPES) },
        may: { byteOffset: whole },
      }),
      values: object({ must: start, may: { byteOffset: whole } }),
    },
  });
  const corner = numbers(...Object.values(NUMBERS_IN));
  const accessor = object({
    must: {
      componentType: oneOf(...Object.keys(BYTES_IN).map(Number)),
      count: whole,
      type: oneOf(...Object.keys(NUMBERS_IN)),
    },
    may: { ...start, byteOffset: whole, normalized: flag, sparse },
    spare: { max: corner, min: corner },
  });
  const accessors = read<Accessor>("accessors", (value) => {
    const one = accessor(value) as Accessor | undefined;
    if (!one || (one.sparse?.count ?? 0) > one.count) return undefined;
    if (one.bufferView === undefined) return one;
    const { byteLength, byteStride } = bufferViews[one.bufferView]!;
    // The loader reads a sparse list over wider rows wrongly: all in a row becomes part of the list.
    if (one.sparse && byteStride && byteStride !== bytesOf(one)) return undefined;
    const offset = one.byteOffset ?? 0;
    // The loader copies whole rows, from the one the first number stands in.
    const from = byteStride ? offset - (offset % byteStride) : offset;
    return from + one.count * (byteStride || bytesOf(one)) <= byteLength ? one : undefined;
  });

  const images = readSpare<Picture>("images", (value) => {
    const { bufferView, uri } = (value ?? {}) as { bufferView?: unknown; uri?: unknown };
    // The browser tells pictures apart by itself, and under this type it never runs a drawing.
    if (at(bufferViews)(bufferView) !== undefined) return { bufferView, mimeType: "image/png" };
    return typeof uri === "string" && PICTURE.test(uri) ? { uri } : undefined;
  });
  const samplers = readSpare("samplers", sampler);
  const texture = object({ must: { source: at(images) }, spare: { sampler: at(samplers) } });
  const textures = readSpare<{ source: number }>("textures", (value) => {
    type Source = { source?: unknown } | undefined;
    const from = value as { extensions?: Record<string, Source>; sampler?: unknown } & Source;
    const { EXT_texture_avif: avif, EXT_texture_webp: webp } = from?.extensions ?? {};
    return texture({
      sampler: from?.sampler,
      source: webp?.source ?? avif?.source ?? from?.source,
    });
  });
  const materials = readSpare("materials", materialOf(textures));

  const numbersOf = (...types: Accessor["type"][]) =>
    at(accessors, ({ type }) => types.includes(type));
  /** Numbers the loader reads one after another, whatever lies between them. */
  const inRow = (type: Accessor["type"], known: number[]) =>
    at(accessors, (one) => {
      const { byteStride } = bufferViews[one.bufferView!] ?? {};
      const close = !byteStride || byteStride === bytesOf(one);
      return close && one.type === type && known.includes(one.componentType);
    });
  const targets = listOf(
    object({
      may: { ...each("NORMAL POSITION", numbersOf("VEC3")), COLOR_0: numbersOf("VEC3", "VEC4") },
    }),
  );
  const primitive = object({
    must: {
      attributes: object({
        must: { POSITION: numbersOf("VEC3") },
        may: {
          ...each("JOINTS_0 TANGENT WEIGHTS_0", numbersOf("VEC4")),
          ...each("TEXCOORD_0 TEXCOORD_1 TEXCOORD_2 TEXCOORD_3", numbersOf("VEC2")),
          COLOR_0: numbersOf("VEC3", "VEC4"),
          NORMAL: numbersOf("VEC3"),
        },
      }),
    },
    may: { indices: inRow("SCALAR", INDEX_TYPES), mode: oneOf(0, 1, 2, 3, 4, 5, 6), targets },
    spare: { material: at(materials) },
  });
  const countsOf = (named: Named) => Object.values(named).map((index) => accessors[index]!.count);
  const part = (value: unknown) => {
    const one = primitive(value) as Primitive | undefined;
    if (!one) return undefined;
    const points = accessors[one.attributes.POSITION!]!.count;
    const lists = [one.attributes, ...(one.targets ?? [])];
    // The loader goes over whole lists, so a longer one would cost more than the points it is for.
    return lists.every((list) => countsOf(list).every((count) => count === points))
      ? one
      : undefined;
  };
  const meshes = read<Glb["meshes"][number]>(
    "meshes",
    object({ must: { primitives: listOf(part) }, may: { weights: listOf(number) } }),
  );

  // Nodes name each other, so here a name is only checked against the end of the list.
  const node = at(listed("nodes"));
  const skins = read<Glb["skins"][number]>("skins", (value) => {
    const one = object({
      must: { joints: listOf(node) },
      may: { inverseBindMatrices: inRow("MAT4", [FLOAT]) },
    })(value) as Glb["skins"][number] | undefined;
    if (one?.inverseBindMatrices === undefined) return one;
    return accessors[one.inverseBindMatrices]!.count < one.joints.length ? undefined : one;
  });
  const lights = readSpare(
    "lights",
    light,
    (json.extensions as Lists | undefined)?.[LIGHTS] as Lists,
  );
  const copied = object({
    may: {
      ...each("SCALE TRANSLATION", numbersOf("VEC3")),
      ROTATION: numbersOf("VEC4"),
      _COLOR_0: numbersOf("VEC3", "VEC4"),
    },
  });
  const copies = (value: unknown) => {
    const one = copied(value) as Named | undefined;
    return one && new Set(countsOf(one)).size <= 1 ? one : undefined;
  };
  const nodes = read<GltfNode>(
    "nodes",
    object({
      may: {
        children: listOf(node),
        matrix: numbers(16),
        mesh: at(meshes),
        rotation: numbers(4),
        ...each("scale translation", numbers(3)),
        skin: at(skins),
        weights: listOf(number),
        extensions: object({
          may: { [COPIES]: object({ must: { attributes: copies } }) },
          spare: { [LIGHTS]: object({ must: { light: at(lights) } }) },
        }),
      },
    }),
  );
  const scene = listed("scenes")[(json.scene as number | undefined) ?? 0];
  const shown = object({ must: { nodes: listOf(node) } })(scene) as Glb["scenes"][number];
  if (!shown) throw new Error("GLB shows nothing");
  return {
    ...{ accessors, buffers, bufferViews, images, materials, meshes, nodes, samplers, skins },
    ...{ scene: 0, scenes: [shown], textures, extensions: { [LIGHTS]: { lights } } },
  };
}

/** Leaves nothing in a GLB but what is drawn, each value checked. */
export function keepShown(json: Record<string, unknown>, size: number): Glb {
  const { extensionsUsed: used, extensionsRequired: required } = json;
  const lists = (names: unknown, name: string) => Array.isArray(names) && names.includes(name);
  if (lists(used, DRACO) || PACKED.some((name) => lists(required, name)))
    throw new Error("GLB is packed in a way that is not read");
  const shown = readShown(json, size);
  for (const name of Object.keys(json)) delete json[name];
  // The loader reads these two effects only when a file lists them.
  const extensionsUsed = ["KHR_materials_unlit", "KHR_texture_transform"];
  return Object.assign(json, shown, { extensionsUsed });
}
