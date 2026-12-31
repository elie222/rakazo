import type {
  ColorTokens,
  MobileRadiusScale,
  ResolvedAppearance,
  UiThemeId,
  WebColorTokens,
} from "./index.js";
import {
  cssVariableName,
  darkTokens,
  isUiThemeId,
  lightTokens,
  mobileRadius,
  mobileRadiusForTheme,
  RADIUS,
  surfacePalette,
  tokensForTheme,
  UI_THEME_PRESETS,
  webDarkTokens,
  webLightTokens,
  webTokensForTheme,
} from "./index.js";

export const UI_CUSTOM_THEME_STORAGE_KEY = "rakazo.uiCustomTheme";
export const UI_CUSTOM_THEME_CSS_STORAGE_KEY = "rakazo.uiCustomThemeCss";

export const UI_THEME_RADIUS_PRESETS = ["sharp", "default", "soft", "round"] as const;

export type UiThemeRadiusPreset = (typeof UI_THEME_RADIUS_PRESETS)[number];

export type UiThemeSelection = UiThemeId | "custom";

type CustomThemeModeInput = {
  readonly background: string;
  readonly surface: string;
  readonly accent: string;
};

export type CustomThemeDefinition = {
  readonly dark: CustomThemeModeInput;
  readonly light: CustomThemeModeInput;
  readonly radius: UiThemeRadiusPreset;
};

const RADIUS_PRESET_SPECS: Record<
  UiThemeRadiusPreset,
  { readonly css: string; readonly mobile: MobileRadiusScale }
> = {
  sharp: { css: "0.375rem", mobile: { input: 6, group: 8, card: 10, pill: 999 } },
  default: { css: RADIUS, mobile: mobileRadius },
  soft: { css: "0.875rem", mobile: { input: 14, group: 18, card: 20, pill: 999 } },
  round: { css: "1rem", mobile: { input: 15, group: 20, card: 22, pill: 999 } },
};

const HEX6 = /^#[0-9a-f]{6}$/i;

function normalizeHex6(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (HEX6.test(trimmed)) return trimmed.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return null;
}

function hexToRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((c) => c.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

function mixHex(a: string, b: string, weightB: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  const w = Math.max(0, Math.min(1, weightB));
  return rgbToHex(ar * (1 - w) + br * w, ag * (1 - w) + bg * w, ab * (1 - w) + bb * w);
}

function relativeLuminance(hex: string): number {
  const channels = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function hexContrast(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Nudge a link color toward white or black until it meets WCAG AA (4.5:1) on both surfaces. */
function readableAccent(
  accent: string,
  bg: string,
  surface: string,
  mode: ResolvedAppearance,
): string {
  if (hexContrast(accent, bg) >= 4.5 && hexContrast(accent, surface) >= 4.5) return accent;
  const target = mode === "dark" ? "#FFFFFF" : "#000000";
  for (let step = 1; step <= 12; step++) {
    const candidate = mixHex(accent, target, step / 12);
    if (hexContrast(candidate, bg) >= 4.5 && hexContrast(candidate, surface) >= 4.5) {
      return candidate;
    }
  }
  return mixHex(accent, target, 0.85);
}

function deriveCustomMode(
  input: CustomThemeModeInput,
  mode: ResolvedAppearance,
): { mobile: Partial<ColorTokens>; web: Partial<WebColorTokens> } {
  const isDark = mode === "dark";
  const background = input.background;
  const card = input.surface;
  const sidebar = isDark ? mixHex(background, "#000000", 0.2) : mixHex(background, card, 0.55);
  const dialog = isDark ? mixHex(background, card, 0.52) : mixHex(background, "#FFFFFF", 0.7);
  const popover = isDark ? card : mixHex(background, "#FFFFFF", 0.85);
  const foreground = isDark ? mixHex("#F5F5F7", card, 0.08) : mixHex("#14161A", card, 0.08);
  const primaryForeground = isDark ? background : mixHex("#FFFFFF", background, 0.25);
  const primaryHover = isDark
    ? mixHex(foreground, background, 0.14)
    : mixHex(foreground, "#FFFFFF", 0.14);
  const chatUser = isDark
    ? mixHex(card, input.accent, 0.16)
    : mixHex(foreground, input.accent, 0.12);
  const chatUserForeground = hexContrast("#FFFFFF", chatUser) >= 4.5 ? "#FFFFFF" : "#14161A";
  const link = readableAccent(input.accent, background, card, mode);
  const tint = isDark ? mixHex(card, "#FFFFFF", 0.42) : mixHex(card, "#000000", 0.62);
  return surfacePalette({
    mode,
    background,
    dialog,
    sidebar,
    card,
    popover,
    foreground,
    tint,
    primaryForeground,
    primaryHover,
    chatUser,
    chatUserForeground,
    link,
    ring: link,
  });
}

function radiusPresetFromCss(value: unknown): UiThemeRadiusPreset | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if ((UI_THEME_RADIUS_PRESETS as readonly string[]).includes(trimmed)) {
    return trimmed as UiThemeRadiusPreset;
  }
  const px = trimmed.endsWith("rem")
    ? Number.parseFloat(trimmed) * 16
    : trimmed.endsWith("px")
      ? Number.parseFloat(trimmed)
      : Number.NaN;
  if (!Number.isFinite(px)) return null;
  if (px <= 8) return "sharp";
  if (px <= 12.5) return "default";
  if (px <= 14.5) return "soft";
  return "round";
}

export function defaultCustomTheme(base: UiThemeId = "nord"): CustomThemeDefinition {
  const preset = UI_THEME_PRESETS.find((item) => item.id === base) ?? UI_THEME_PRESETS[0]!;
  return {
    dark: {
      background: preset.webDark.background.toUpperCase(),
      surface: preset.webDark.card.toUpperCase(),
      accent: preset.webDark.link.toUpperCase(),
    },
    light: {
      background: preset.webLight.background.toUpperCase(),
      surface: preset.webLight.card.toUpperCase(),
      accent: preset.webLight.link.toUpperCase(),
    },
    radius: radiusPresetFromCss(preset.radius) ?? "default",
  };
}

export function normalizeCustomTheme(raw: unknown): CustomThemeDefinition {
  const fallback = defaultCustomTheme();
  if (!raw || typeof raw !== "object") return fallback;
  const record = raw as Record<string, unknown>;
  const readMode = (value: unknown, fb: CustomThemeModeInput): CustomThemeModeInput => {
    if (!value || typeof value !== "object") return fb;
    const obj = value as Record<string, unknown>;
    return {
      background: normalizeHex6(obj.background) ?? fb.background,
      surface: normalizeHex6(obj.surface ?? obj.card) ?? fb.surface,
      accent: normalizeHex6(obj.accent ?? obj.link ?? obj.ring) ?? fb.accent,
    };
  };
  return {
    dark: readMode(record.dark, fallback.dark),
    light: readMode(record.light, fallback.light),
    radius: radiusPresetFromCss(record.radius) ?? fallback.radius,
  };
}

export function isUiThemeSelection(value: string | null | undefined): value is UiThemeSelection {
  return value === "custom" || isUiThemeId(value);
}

export function normalizeUiThemeSelection(raw: string | null | undefined): UiThemeSelection {
  return isUiThemeSelection(raw) ? raw : "default";
}

export function radiusForCustomTheme(custom: CustomThemeDefinition): string {
  return RADIUS_PRESET_SPECS[custom.radius].css;
}

export function tokensForThemeSelection(
  selection: UiThemeSelection,
  appearance: ResolvedAppearance,
  custom?: CustomThemeDefinition | null,
): ColorTokens {
  if (selection !== "custom") return tokensForTheme(selection, appearance);
  const def = custom ?? defaultCustomTheme();
  const derived = deriveCustomMode(appearance === "light" ? def.light : def.dark, appearance);
  return { ...(appearance === "light" ? lightTokens : darkTokens), ...derived.mobile };
}

export function webTokensForThemeSelection(
  selection: UiThemeSelection,
  appearance: ResolvedAppearance,
  custom?: CustomThemeDefinition | null,
): WebColorTokens {
  if (selection !== "custom") return webTokensForTheme(selection, appearance);
  const def = custom ?? defaultCustomTheme();
  const derived = deriveCustomMode(appearance === "light" ? def.light : def.dark, appearance);
  return { ...(appearance === "light" ? webLightTokens : webDarkTokens), ...derived.web };
}

export function mobileRadiusForSelection(
  selection: UiThemeSelection,
  custom?: CustomThemeDefinition | null,
): MobileRadiusScale {
  if (selection !== "custom") return mobileRadiusForTheme(selection);
  return RADIUS_PRESET_SPECS[(custom ?? defaultCustomTheme()).radius].mobile;
}

export function customThemeCssVars(
  custom: CustomThemeDefinition,
  appearance: ResolvedAppearance,
): Record<string, string> {
  const palette = webTokensForThemeSelection("custom", appearance, custom);
  const vars: Record<string, string> = {};
  for (const token of Object.keys(palette) as (keyof WebColorTokens)[]) {
    vars[cssVariableName(token)] = palette[token].toLowerCase();
  }
  vars["--radius"] = radiusForCustomTheme(custom);
  return vars;
}

/** Exports a JSON object compatible with both in-app import and `RAKAZO_THEME`. */
export function exportCustomThemeJson(custom: CustomThemeDefinition): string {
  const dark = deriveCustomMode(custom.dark, "dark").web;
  const light = deriveCustomMode(custom.light, "light").web;
  return JSON.stringify(
    {
      dark: {
        background: custom.dark.background,
        card: custom.dark.surface,
        sidebar: dark.sidebar,
        link: custom.dark.accent,
      },
      light: {
        background: custom.light.background,
        card: custom.light.surface,
        sidebar: light.sidebar,
        link: custom.light.accent,
      },
      radius: radiusForCustomTheme(custom),
    },
    null,
    2,
  );
}

/** Parses either compact custom-theme JSON or a `RAKAZO_THEME` JSON object. */
export function parseCustomThemeJson(source: string): CustomThemeDefinition | null {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const hasAny =
    (record.dark && typeof record.dark === "object") ||
    (record.light && typeof record.light === "object") ||
    typeof record.radius === "string";
  if (!hasAny) return null;
  const validateMode = (value: unknown): boolean => {
    if (value === undefined) return true;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    for (const key of ["background", "surface", "card", "accent", "link", "ring"]) {
      if (obj[key] !== undefined && normalizeHex6(obj[key]) === null) return false;
    }
    return true;
  };
  if (!validateMode(record.dark) || !validateMode(record.light)) return null;
  if (record.radius !== undefined && radiusPresetFromCss(record.radius) === null) return null;
  return normalizeCustomTheme(record);
}
