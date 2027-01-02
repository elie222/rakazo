import type { ColorTokens, ResolvedAppearance, UiThemeId, WebColorTokens } from "./index.js";
import {
  cssVariableName,
  darkTokens,
  isUiThemeId,
  lightTokens,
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

export type UiThemeSelection = UiThemeId | "custom";

type CustomThemeModeInput = {
  readonly background: string;
  readonly surface: string;
  readonly accent: string;
};

export type CustomThemeDefinition = {
  readonly dark: CustomThemeModeInput;
  readonly light: CustomThemeModeInput;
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

/** The picks saved for a mode. Either mode accepts any colour, so the background sets the tone. */
function customPicks(
  custom: CustomThemeDefinition | null | undefined,
  appearance: ResolvedAppearance,
): { input: CustomThemeModeInput; tone: ResolvedAppearance } {
  const input = (custom ?? defaultCustomTheme())[appearance];
  const darkBackground =
    hexContrast("#FFFFFF", input.background) > hexContrast("#000000", input.background);
  return { input, tone: darkBackground ? "dark" : "light" };
}

export function defaultCustomTheme(base: UiThemeId = "default"): CustomThemeDefinition {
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
  };
}

export function isUiThemeSelection(value: string | null | undefined): value is UiThemeSelection {
  return value === "custom" || isUiThemeId(value);
}

export function normalizeUiThemeSelection(raw: string | null | undefined): UiThemeSelection {
  return isUiThemeSelection(raw) ? raw : "default";
}

export function tokensForThemeSelection(
  selection: UiThemeSelection,
  appearance: ResolvedAppearance,
  custom?: CustomThemeDefinition | null,
): ColorTokens {
  if (selection !== "custom") return tokensForTheme(selection, appearance);
  const { input, tone } = customPicks(custom, appearance);
  const derived = deriveCustomMode(input, tone);
  return { ...(tone === "light" ? lightTokens : darkTokens), ...derived.mobile };
}

export function webTokensForThemeSelection(
  selection: UiThemeSelection,
  appearance: ResolvedAppearance,
  custom?: CustomThemeDefinition | null,
): WebColorTokens {
  if (selection !== "custom") return webTokensForTheme(selection, appearance);
  const { input, tone } = customPicks(custom, appearance);
  const derived = deriveCustomMode(input, tone);
  return { ...(tone === "light" ? webLightTokens : webDarkTokens), ...derived.web };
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
  vars["--radius"] = RADIUS;
  return vars;
}
