import type { BotColorDef } from "@rakazo/contracts";
import { BOT_COLOR_LIST, botPaletteColor, parseBotAvatarValue } from "@rakazo/contracts";

/** Shared identity color for Avatar Studio reset/fallback (Executive Violet). */
export const DEFAULT_BOT_AVATAR_COLOR = BOT_COLOR_LIST.find((color) => color.id === "violet")!.hex;

/** The bots the invite artwork draws, in order; white would vanish on a light page. */
export const INVITE_AVATAR_COLORS: readonly string[] = (
  ["violet", "green", "orange", "cyan", "blue"] as const
).map((id) => BOT_COLOR_LIST.find((color) => color.id === id)!.hex);

export function shippedHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

export function shippedRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 1831565813) | 0;
    let next = Math.imul(value ^ (value >>> 15), 1 | value);
    next = (next + Math.imul(next ^ (next >>> 7), 61 | next)) ^ next;
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/** Neutral palette entries stay opt-in; custom photo avatars fall back to a chromatic bot hue. */
const NOT_PHOTO_FALLBACK_COLORS = new Set(["white", "gray"]);
const PHOTO_FALLBACK_COLORS = BOT_COLOR_LIST.filter(({ id }) => !NOT_PHOTO_FALLBACK_COLORS.has(id));

function fallbackPaletteColor(identity: string, palette: readonly BotColorDef[]): BotColorDef {
  const seed = (shippedHash(identity) ^ Math.imul(1, 2654435769)) >>> 0;
  const index = Math.floor(shippedRandom((seed ^ 2654435769) >>> 0)() * palette.length);
  return palette[index % palette.length] ?? palette[0]!;
}

export function resolvePersonaColorDef(
  identity: string,
  explicitColor?: string | null,
): BotColorDef {
  if (explicitColor) {
    const parsed = parseBotAvatarValue(explicitColor);
    if (parsed.kind === "image") return fallbackPaletteColor(identity, PHOTO_FALLBACK_COLORS);
    if (parsed.kind === "shape" || parsed.kind === "color") explicitColor = parsed.color;
    const clean = explicitColor.toLowerCase();
    const foundById = botPaletteColor(explicitColor);
    if (foundById) return foundById;
    const foundByHex = BOT_COLOR_LIST.find(
      (c) => c.hex.toLowerCase() === clean || c.previousHex?.toLowerCase() === clean,
    );
    if (foundByHex) return foundByHex;
    if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(explicitColor)) {
      return { id: "custom", name: "Custom", hex: explicitColor };
    }
  }
  return fallbackPaletteColor(identity, BOT_COLOR_LIST);
}

/** Enough for white text while keeping the bubble close to the avatar's color. */
const BUBBLE_TEXT_CONTRAST = 3;
const LIGHT_TEXT = "#FFFFFF";

/**
 * Your messages in a bot's chat wear that bot's color under white text, deepened only as far as
 * 3:1 contrast so the bubble still matches the avatar. The color darkens in OKLCH so it keeps its
 * hue and saturation instead of turning muddy. Photo avatars get a stable chromatic hue from the
 * bot's identity; explicit white avatars keep the neutral bubble.
 */
export function chatUserBubbleColors(
  avatarValue: string,
  identity: string,
): { background: string; foreground: string } | undefined {
  const parsed = parseBotAvatarValue(avatarValue);
  const def =
    parsed.kind === "image" || parsed.kind === "other"
      ? fallbackPaletteColor(identity, PHOTO_FALLBACK_COLORS)
      : resolvePersonaColorDef(identity, parsed.color);
  if (def.id === "white" || expandHex(def.hex).toUpperCase() === "FFFFFF") return undefined;
  const background = contrastingTint(
    `#${expandHex(def.hex)}`.toUpperCase(),
    LIGHT_TEXT,
    BUBBLE_TEXT_CONTRAST,
    "#000000",
  );
  return { background, foreground: LIGHT_TEXT };
}

/** Keep the avatar hue while making small sender labels readable on the chat surface. */
export function botNameColor(
  hex: string | undefined,
  surface: { muted: string; foreground: string },
) {
  return contrastingTint(hex, surface.muted, 4.5, surface.foreground);
}

/** White, gray and brown tint too close to a bot's plain bubble, and red reads as an error. */
const NOT_PERSON_COLORS = new Set(["white", "gray", "brown", "red"]);
const PERSON_COLORS = BOT_COLOR_LIST.filter(({ id }) => !NOT_PERSON_COLORS.has(id));
/** How much of a person's color their bubble takes over the received surface. */
const PERSON_TINT = 0.2;

/**
 * Someone else's messages in a shared chat: a soft tint of a color that is always theirs, so they
 * read apart from bots (plain bubble) and from you (solid bubble).
 */
export function personColors(personId: string, surface: { muted: string; foreground: string }) {
  const { hex } = PERSON_COLORS[shippedHash(personId) % PERSON_COLORS.length]!;
  const bubble = mixHex(surface.muted, hex, PERSON_TINT);
  return {
    bubble,
    name: contrastingTint(hex, bubble, 4.5, surface.foreground),
    avatar: contrastingTint(hex, LIGHT_TEXT, BUBBLE_TEXT_CONTRAST, "#000000"),
    avatarText: LIGHT_TEXT,
  };
}

function mixHex(base: string, tint: string, amount: number): string {
  const [from, to] = [expandHex(base), expandHex(tint)];
  return `#${[0, 2, 4]
    .map((offset) => {
      const channel = (hex: string) => Number.parseInt(hex.slice(offset, offset + 2), 16);
      return Math.round(channel(from) * (1 - amount) + channel(to) * amount)
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`.toUpperCase();
}

function contrastingTint(
  hex: string | undefined,
  surface: string,
  ratio: number,
  fallback: string,
) {
  if (!hex) return fallback;
  if (contrastRatio(hex, surface) >= ratio) return hex;
  const [lightness, chroma, hue] = hexToOklch(hex);
  const step = relativeLuminance(surface) > relativeLuminance(fallback) ? -0.01 : 0.01;
  for (let l = lightness + step; l > 0 && l < 1; l += step) {
    const tint = oklchToHex(l, chroma, hue);
    if (contrastRatio(tint, surface) >= ratio) return tint;
  }
  return fallback;
}

function hexToOklch(hex: string): [number, number, number] {
  const c = expandHex(hex);
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = (Number.parseInt(c.substring(offset, offset + 2), 16) || 0) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [lightness, Math.hypot(a, bb), Math.atan2(bb, a)];
}

function oklchToHex(lightness: number, chroma: number, hue: number): string {
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return `#${linear
    .map((value) => {
      const v = Math.min(1, Math.max(0, value));
      const srgb = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
      return Math.round(srgb * 255)
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`.toUpperCase();
}

/**
 * Which ink a bot's eyes take. They are cut-outs in the page color (dark in dark mode, light in
 * light mode), unless the body is pale or dark enough that the cut-out would fade in one theme;
 * then they stay the ink that contrasts with the body. Amber, emerald and cyan are pale enough.
 */
export function botEyeTone(bodyHex: string): "page" | "dark" | "light" {
  if (contrastRatio(bodyHex, "#FFFFFF") < 2.4) return "dark";
  if (contrastRatio(bodyHex, "#000000") < 2) return "light";
  return "page";
}

/** The eye ink {@link botEyeTone} picks, on a page with these two colors. */
export function botEyeInk(bodyColor: string, page: { background: string; foreground: string }) {
  const tone = botEyeTone(bodyColor);
  if (tone === "page") return page.background;
  const [darker, lighter] =
    contrastRatio(page.background, "#FFFFFF") > contrastRatio(page.foreground, "#FFFFFF")
      ? [page.background, page.foreground]
      : [page.foreground, page.background];
  return tone === "dark" ? darker : lighter;
}

/** WCAG contrast ratio between two hex colors. */
export function contrastRatio(a: string, b: string): number {
  const [high, low] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
}

function relativeLuminance(hex: string): number {
  const c = expandHex(hex);
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = (Number.parseInt(c.substring(offset, offset + 2), 16) || 0) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

export function expandHex(hex: string): string {
  const c = hex.replace("#", "");
  if (c.length === 3) {
    const r = c[0] ?? "0";
    const g = c[1] ?? "0";
    const b = c[2] ?? "0";
    return `${r}${r}${g}${g}${b}${b}`;
  }
  return c;
}
