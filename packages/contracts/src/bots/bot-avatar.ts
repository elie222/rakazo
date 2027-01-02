import * as z from "zod";

/** Per-bot set. Missing values belong to the original renderer. */
export const BotAvatarSetSchema = z.enum(["organic", "graphic", "matte", "birds", "rakazo"]);
export type BotAvatarSet = z.infer<typeof BotAvatarSetSchema>;
export const DEFAULT_NEW_BOT_AVATAR_SET: BotAvatarSet = "organic";

export function resolveBotAvatarSet(value?: string | null): BotAvatarSet {
  return BotAvatarSetSchema.options.find((set) => set === value) ?? "organic";
}

export function affectsAvatarGeneration(kind: unknown) {
  return kind === "preferences" || kind === "capabilities";
}

export function canCreateAvatarDesigner(generation?: {
  available: boolean;
  canCreateDesigner?: boolean;
}) {
  return generation?.available && generation.canCreateDesigner !== false;
}

export function isIllustratedSet(set?: string | null) {
  return set === "graphic" || set === "matte" || set === "birds";
}

export interface BotColorDef {
  id: string;
  name: string;
  /** The bot's one color: its avatar, name and bubble all start from it. */
  hex: string;
  /** Deeper value this color was stored as before; existing bots still resolve through it. */
  previousHex?: string;
}

/** The one bot palette: every picker offers it and the server assigns from it. */
export const BOT_COLOR_LIST: readonly BotColorDef[] = [
  { id: "white", name: "Staff White", hex: "#FFFFFF" },
  {
    id: "violet",
    name: "Executive Violet",
    hex: "#A97EFE",
    previousHex: "#8B5CF6",
  },
  {
    id: "green",
    name: "Emerald",
    hex: "#00C972",
    previousHex: "#10B981",
  },
  {
    id: "orange",
    name: "Forge Orange",
    hex: "#FF781C",
    previousHex: "#F97316",
  },
  {
    id: "cyan",
    name: "Cyber Cyan",
    hex: "#1CC3B0",
    previousHex: "#06B6D4",
  },
  {
    id: "blue",
    name: "Cobalt Blue",
    hex: "#2A92FE",
    previousHex: "#3B82F6",
  },
  {
    id: "yellow",
    name: "Amber Gold",
    hex: "#FFAF38",
    previousHex: "#EAB308",
  },
  {
    id: "brown",
    name: "Caramel Bronze",
    hex: "#A27952",
    previousHex: "#8D6E63",
  },
  {
    id: "red",
    name: "Crimson Red",
    hex: "#FF3E51",
    previousHex: "#EF4444",
  },
  {
    id: "magenta",
    name: "Neon Pink",
    hex: "#FF5EB1",
    previousHex: "#EC4899",
  },
  {
    id: "gray",
    name: "Slate Silver",
    hex: "#94A3B8",
    previousHex: "#64748B",
  },
];

export const BOT_COLORS: readonly string[] = BOT_COLOR_LIST.map((color) => color.hex);

/** Matches the eight shipped mascot shapes in `@rakazo/core`. */
export const BOT_AVATAR_SHAPE_COUNT = 8;

/** Matches the ten organic silhouette families in `@rakazo/core`. */
export const BOT_AVATAR_ORGANIC_FAMILY_COUNT = 10;

/**
 * 256x256 webp data URLs from Avatar Studio stay well under this. Cap writes so
 * a pasted raw photo cannot bloat every bot list payload.
 */
export const BOT_AVATAR_VALUE_MAX_LENGTH = 200_000;

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SHAPE_SUFFIX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})::shape_\d+$/;
const ORGANIC_SUFFIX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})::organic_\d+$/;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

export const BOT_AVATAR_FILE_PATH = "/api/v1/bot-avatars";
const AVATAR_FILE_URL = new RegExp(`^${BOT_AVATAR_FILE_PATH}/[\\w-]+/[\\w-]+/[a-f0-9]{32}$`);

/** In place of the version: any bot's picture, drawn ones too, small and for a watch's black page. */
export const SMALL_BOT_AVATAR = "small";

export function botAvatarFileUrl(spaceId: string, botId: string, version: string): string | null {
  const url = `${BOT_AVATAR_FILE_PATH}/${spaceId}/${botId}/${version}`;
  return isBotAvatarFileUrl(url) ? url : null;
}

export function isBotAvatarFileUrl(value: string): boolean {
  return AVATAR_FILE_URL.test(value);
}

/** A saved photo that can be displayed directly, without rendering avatar artwork. */
export function botAvatarPhoto(value: string): string | undefined {
  if (isBotAvatarFileUrl(value)) return value;
  return value?.startsWith("data:image/") && isBotAvatarValue(value) ? value : undefined;
}

export const AVATAR_PROPS = [
  "mail",
  "search",
  "code",
  "coffee",
  "camera",
  "calendar",
  "book",
  "rocket",
  "record",
  "chart",
  "gift",
  "globe",
  "none",
] as const;
export const AVATAR_HATS = [
  "none",
  "headphones",
  "sprout",
  "wizard",
  "flower",
  "rain",
  "beanie",
] as const;
export const BIRD_OUTFITS = ["pilot", "gardener", "dj", "artist", "sailor", "ranger"] as const;
export interface AvatarWardrobe {
  prop: (typeof AVATAR_PROPS)[number];
  hat: (typeof AVATAR_HATS)[number];
  outfit: (typeof BIRD_OUTFITS)[number];
}

// Like ::shape_, this travels with the bot's color through roster, chat and exports.
export function parseWardrobe(
  value: string,
): { color: string; wardrobe: AvatarWardrobe } | undefined {
  if (!value.startsWith("#") || !value.includes("::wear_")) return;
  const [color, suffix, extra] = value.split("::wear_");
  if (!color || !suffix || extra !== undefined || !HEX_COLOR.test(color)) return;
  const parts = suffix.split(".");
  if (parts.length !== 3) return;
  const prop = AVATAR_PROPS.find((v) => v === parts[0]);
  const hat = AVATAR_HATS.find((v) => v === parts[1]);
  const outfit = BIRD_OUTFITS.find((v) => v === parts[2]);
  if (prop && hat && outfit) return { color, wardrobe: { prop, hat, outfit } };
}
export function wardrobeValue(color: string, { prop, hat, outfit }: AvatarWardrobe) {
  return `${color}::wear_${prop}.${hat}.${outfit}`;
}

export type ParsedBotAvatar =
  | { kind: "image"; imageUrl: string }
  | { kind: "shape"; color: string; shapeIndex: number }
  | { kind: "color"; color: string }
  | { kind: "other"; raw: string };

export function botPaletteColor(key: string) {
  const clean = key.toLowerCase();
  return BOT_COLOR_LIST.find((item) => item.id === clean || item.name.toLowerCase() === clean);
}

export function parseOrganicAvatarPreset(
  raw: string,
): { color: string; family: number } | undefined {
  if (!ORGANIC_SUFFIX.test(raw)) return undefined;
  const [color, rawFamily = "0"] = raw.split("::organic_");
  const parsed = Number(rawFamily);
  if (!color || !Number.isSafeInteger(parsed)) return undefined;
  return { color, family: parsed % BOT_AVATAR_ORGANIC_FAMILY_COUNT };
}

export function organicAvatarPresetValue(color: string, family: number): string {
  const index = Math.abs(Math.trunc(family)) % BOT_AVATAR_ORGANIC_FAMILY_COUNT;
  return `${color}::organic_${index}`;
}

export function parseBotAvatarValue(raw: string): ParsedBotAvatar {
  if (raw.startsWith("data:image/") || isBotAvatarFileUrl(raw)) {
    return { kind: "image", imageUrl: raw };
  }
  const organic = parseOrganicAvatarPreset(raw);
  if (organic) return { kind: "color", color: organic.color };
  if (raw.includes("::shape_")) {
    const parts = raw.split("::shape_");
    const color = parts[0] || "#F97316";
    const rawShape = parts[1] ?? "0";
    const parsedShape = /^\d+$/.test(rawShape) ? Number(rawShape) : 0;
    const shapeIndex = Number.isSafeInteger(parsedShape) ? parsedShape % BOT_AVATAR_SHAPE_COUNT : 0;
    return { kind: "shape", color, shapeIndex };
  }
  const dressed = parseWardrobe(raw);
  if (dressed) return { kind: "color", color: dressed.color };
  if (HEX_COLOR.test(raw)) return { kind: "color", color: raw };
  const palette = botPaletteColor(raw);
  if (palette) return { kind: "color", color: palette.hex };
  return { kind: "other", raw };
}

/** True for values we persist on `bots.color` (hex, encoded shape, organic preset, or data image). */
export function isBotAvatarValue(raw: string): boolean {
  if (!raw || raw.length > BOT_AVATAR_VALUE_MAX_LENGTH) return false;
  return (
    HEX_COLOR.test(raw) ||
    ORGANIC_SUFFIX.test(raw) ||
    SHAPE_SUFFIX.test(raw) ||
    DATA_IMAGE.test(raw) ||
    !!parseWardrobe(raw)
  );
}

export const BotAvatarValueSchema = z
  .string()
  .min(1)
  .max(BOT_AVATAR_VALUE_MAX_LENGTH)
  .refine(isBotAvatarValue, { message: "Invalid bot avatar" });
