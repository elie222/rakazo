import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  customThemeCssVars,
  defaultCustomTheme,
  exportCustomThemeJson,
  isUiThemeSelection,
  mobileRadiusForSelection,
  normalizeCustomTheme,
  normalizeUiThemeSelection,
  parseCustomThemeJson,
  tokensForThemeSelection,
  webTokensForThemeSelection,
} from "./custom-theme.js";
import type { ColorTokens } from "./index.js";
import {
  botColors,
  cssVariableName,
  darkTokens,
  isUiThemeId,
  lightTokens,
  mobileRadiusForTheme,
  normalizeAppearancePreference,
  normalizeUiThemeId,
  persistAppearancePreference,
  renderTokensCss,
  resolveAppearance,
  resolveAppearancePreference,
  tokensForAppearance,
  tokensForTheme,
  UI_APPEARANCE_STORAGE_KEY,
  UI_THEME_IDS,
  UI_THEME_PRESETS,
  webDarkOverrides,
  webDarkTokens,
  webLightOverrides,
  webLightTokens,
  webTokensForAppearance,
  webTokensForTheme,
} from "./index.js";

describe("appearance preference", () => {
  it("defaults unknown values to system", () => {
    expect(normalizeAppearancePreference(null)).toBe("system");
    expect(normalizeAppearancePreference("nope")).toBe("system");
    expect(normalizeAppearancePreference("light")).toBe("light");
  });

  it("resolves system from the platform scheme", () => {
    expect(resolveAppearance("system", "light")).toBe("light");
    expect(resolveAppearance("system", "dark")).toBe("dark");
    expect(resolveAppearance("dark", "light")).toBe("dark");
  });

  it("reads and writes storage", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    expect(resolveAppearancePreference({ storage })).toBe("system");
    persistAppearancePreference("light", storage);
    expect(store.get(UI_APPEARANCE_STORAGE_KEY)).toBe("light");
    expect(resolveAppearancePreference({ storage })).toBe("light");
  });

  it("returns distinct light and dark token sets", () => {
    expect(tokensForAppearance("dark")).toBe(darkTokens);
    expect(tokensForAppearance("light")).toBe(lightTokens);
    for (const key of Object.keys(darkTokens) as (keyof ColorTokens)[]) {
      if (
        key === "chatUserForeground" ||
        key === "destructiveForeground" ||
        key === "destructiveFill" ||
        key === "faviconPlate" ||
        key === "unread" ||
        key === "workingDot"
      )
        continue;
      expect(darkTokens[key], key).not.toBe(lightTokens[key]);
    }
    expect(darkTokens.faviconPlate).toBe(lightTokens.faviconPlate);
  });

  it("keeps the working dot the same green in both themes", () => {
    expect(darkTokens.workingDot).toBe(lightTokens.workingDot);
  });

  it("keeps working-state blue in its own semantic token across themes", () => {
    expect(darkTokens.statusWorking).toBeTruthy();
    expect(lightTokens.statusWorking).toBeTruthy();
    expect(darkTokens.statusWorking).toBe(darkTokens.link);
    expect(lightTokens.statusWorking).toBe(lightTokens.link);
    expect(darkTokens.statusWorking).not.toBe(darkTokens.primary);
    expect(lightTokens.statusWorking).not.toBe(lightTokens.primary);
  });

  it("keeps user message surfaces muted, not cream invert", () => {
    const dark = tokensForAppearance("dark");
    const light = tokensForAppearance("light");
    expect(dark.secondary).not.toBe(dark.primary);
    expect(light.secondary).not.toBe(light.primary);
    expect(dark.secondaryForeground).not.toBe(dark.primaryForeground);
  });

  it("separates user bubbles from bot bubbles and the sidebar from the app", () => {
    const dark = tokensForAppearance("dark");
    const light = tokensForAppearance("light");
    expect(dark.chatUser).not.toBe(dark.muted);
    expect(light.chatUser).not.toBe(light.muted);
    expect(dark.sidebar).not.toBe(dark.background);
    expect(light.sidebar).not.toBe(light.background);
  });

  it("tolerates a throwing localStorage getter", () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked");
      },
    });
    try {
      expect(resolveAppearancePreference()).toBe("system");
      persistAppearancePreference("light");
      expect(resolveAppearancePreference()).toBe("system");
    } finally {
      if (desc) Object.defineProperty(globalThis, "localStorage", desc);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });
});

// Composite translucent foregrounds before measuring WCAG 2.x contrast.
function contrastRatio(a: string, b: string): number {
  const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  const alpha = a.length === 9 ? Number.parseInt(a.slice(7, 9), 16) / 255 : 1;
  const backdrop = rgb(b);
  const foreground = rgb(a).map((c, i) => c * alpha + backdrop[i]! * (1 - alpha));
  const luminance = (channels: number[]) =>
    channels.reduce((sum, value, i) => {
      const c = value / 255;
      return (
        sum +
        [0.2126, 0.7152, 0.0722][i]! * (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      );
    }, 0);
  const la = luminance(foreground);
  const lb = luminance(backdrop);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe("light palette readability", () => {
  it.each(["background", "card", "muted"] as const)(
    "keeps faint text readable and lighter than secondary text on %s",
    (surface) => {
      const faint = contrastRatio(lightTokens.faintForeground, lightTokens[surface]);
      const secondary = contrastRatio(lightTokens.mutedForeground, lightTokens[surface]);
      expect(faint).toBeGreaterThanOrEqual(3);
      expect(secondary - faint).toBeGreaterThanOrEqual(1);
    },
  );

  it("separates grouped cells at least as much as the iOS grouped palette", () => {
    expect(contrastRatio(lightTokens.card, lightTokens.background)).toBeGreaterThanOrEqual(
      contrastRatio("#FFFFFF", "#F2F2F7"),
    );
  });

  it("keeps enabled password actions readable", () => {
    expect(
      contrastRatio(lightTokens.primaryForeground, lightTokens.primary),
    ).toBeGreaterThanOrEqual(4.5);
  });
});

describe("dark palette readability", () => {
  // The destructive fill follows the system palette; ordinary body text meets AA.
  it.each(["background", "card", "muted"] as const)(
    "keeps faint text readable on %s",
    (surface) => {
      expect(contrastRatio(darkTokens.faintForeground, darkTokens[surface])).toBeGreaterThanOrEqual(
        3,
      );
    },
  );

  it.each(botColors)("keeps bot identity %s readable on dark messages", (color) => {
    for (const surface of [darkTokens.background, darkTokens.muted]) {
      expect(contrastRatio(color, surface)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe.each([
  ["dark", darkTokens],
  ["light", lightTokens],
] as const)("%s palette contrast", (_name, palette: ColorTokens) => {
  // Opaque text tokens on the surfaces they are drawn on. Secondary and faint text are
  // translucent system label colours and white on the solid red fill is 3.9:1, so the
  // palette matches the iOS design there instead of 4.5:1; they are not listed.
  const pairs: [keyof ColorTokens, keyof ColorTokens][] = [
    ["foreground", "background"],
    ["foreground", "dialog"],
    ["cardForeground", "card"],
    ["popoverForeground", "popover"],
    ["foreground", "muted"],
    ["chatUserForeground", "chatUser"],
    ["chatUserForeground", "unread"],
    ["primaryForeground", "primary"],
    ["sidebarForeground", "sidebar"],
    ["sidebarAccentForeground", "sidebarAccent"],
    ["link", "background"],
    ["link", "card"],
    ["destructive", "background"],
    ["destructive", "card"],
    ["success", "background"],
    ["success", "card"],
  ];

  it.each(pairs)("%s on %s meets WCAG AA (4.5:1)", (text, surface) => {
    expect(contrastRatio(palette[text], palette[surface])).toBeGreaterThanOrEqual(4.5);
  });
});

describe("tokens.css", () => {
  it("derives kebab-case variable names", () => {
    expect(cssVariableName("background")).toBe("--background");
    expect(cssVariableName("mutedForeground")).toBe("--muted-foreground");
    expect(cssVariableName("sidebarAccentForeground")).toBe("--sidebar-accent-foreground");
  });

  it("is generated from the TS palette", () => {
    const onDisk = readFileSync(fileURLToPath(new URL("./tokens.css", import.meta.url)), "utf8");
    expect(onDisk).toBe(renderTokensCss());
  });

  it("scopes light and dark under data-theme", () => {
    const css = renderTokensCss();
    expect(css).toContain('[data-theme="dark"] {\n  color-scheme: dark;');
    expect(css).toContain('[data-theme="light"] {\n  color-scheme: light;');
    expect(css).toContain(`--background: ${webLightTokens.background.toLowerCase()};`);
    expect(css).toContain(`--background: ${webDarkTokens.background.toLowerCase()};`);
  });
});

describe("web palette", () => {
  it.each([
    ["dark", darkTokens, webDarkOverrides, webDarkTokens],
    ["light", lightTokens, webLightOverrides, webLightTokens],
  ] as const)(
    "differs from the %s mobile palette only in its overrides",
    (theme, mobile, overrides, web) => {
      expect(webTokensForAppearance(theme)).toBe(web);
      for (const key of Object.keys(mobile) as (keyof ColorTokens)[]) {
        expect(web[key], key).toBe(
          key in overrides ? overrides[key as keyof typeof overrides] : mobile[key],
        );
      }
    },
  );

  it("renders tokens.css from the web palettes", () => {
    const css = renderTokensCss();
    expect(css).toContain(`--muted-foreground: ${webDarkTokens.mutedForeground.toLowerCase()};`);
    expect(css).toContain(`--muted-foreground: ${webLightTokens.mutedForeground.toLowerCase()};`);
    expect(css).not.toContain(`--muted-foreground: ${darkTokens.mutedForeground.toLowerCase()};`);
  });

  it.each([webDarkTokens, webLightTokens])(
    "gives the web primary fill hover and disabled states",
    (web) => {
      const css = renderTokensCss();
      expect(css).toContain(`--primary-hover: ${web.primaryHover.toLowerCase()};`);
      expect(css).toContain(`--primary-disabled: ${web.primaryDisabled.toLowerCase()};`);
      expect("primaryHover" in darkTokens || "primaryHover" in lightTokens).toBe(false);
    },
  );
});

describe.each([
  ["dark", webDarkTokens],
  ["light", webLightTokens],
] as const)("web %s palette contrast", (theme, palette: ColorTokens) => {
  // Opaque text on the surfaces it is drawn on. The web palette copies the target design
  // exactly, so in light mode success and warning text on cards and white on the red fill
  // sit below 4.5:1 and are not listed.
  const pairs: [keyof ColorTokens, keyof ColorTokens][] = [
    ["foreground", "background"],
    ["foreground", "dialog"],
    ["cardForeground", "card"],
    ["popoverForeground", "popover"],
    ["foreground", "muted"],
    ["mutedForeground", "background"],
    ["mutedForeground", "card"],
    ["chatUserForeground", "chatUser"],
    ["primaryForeground", "primary"],
    ["sidebarForeground", "sidebar"],
    ["link", "background"],
    ["link", "card"],
    ["destructive", "background"],
    ["destructive", "card"],
    ["success", "background"],
    ["warning", "background"],
    ...(theme === "dark"
      ? ([
          ["success", "card"],
          ["warning", "card"],
          ["destructiveForeground", "destructiveFill"],
        ] as [keyof ColorTokens, keyof ColorTokens][])
      : []),
  ];

  it.each(pairs)("%s on %s meets WCAG AA (4.5:1)", (text, surface) => {
    expect(contrastRatio(palette[text], palette[surface])).toBeGreaterThanOrEqual(4.5);
  });
});

describe("ui theme presets", () => {
  it("normalizes unknown theme ids to default", () => {
    expect(isUiThemeId("paper")).toBe(true);
    expect(isUiThemeId("unknown")).toBe(false);
    expect(normalizeUiThemeId(null)).toBe("default");
    expect(normalizeUiThemeId("nope")).toBe("default");
    expect(normalizeUiThemeId("nord")).toBe("nord");
  });

  it("returns the base palettes for default and distinct surfaces for every other preset", () => {
    expect(tokensForTheme("default", "dark")).toBe(darkTokens);
    expect(tokensForTheme("default", "light")).toBe(lightTokens);
    expect(webTokensForTheme("default", "dark")).toBe(webDarkTokens);
    expect(webTokensForTheme("default", "light")).toBe(webLightTokens);
    for (const id of UI_THEME_IDS) {
      if (id === "default") continue;
      expect(webTokensForTheme(id, "dark").background).not.toBe(webDarkTokens.background);
      expect(mobileRadiusForTheme(id).group).toBeGreaterThan(0);
    }
  });

  it("emits scoped light and dark blocks for every non-default preset in tokens.css", () => {
    const css = renderTokensCss();
    for (const preset of UI_THEME_PRESETS) {
      if (preset.id === "default") continue;
      expect(css).toContain(`[data-theme="dark"][data-ui-theme="${preset.id}"]`);
      expect(css).toContain(`[data-theme="light"][data-ui-theme="${preset.id}"]`);
      expect(css).toContain(`--background: ${preset.webDark.background.toLowerCase()};`);
      expect(css).toContain(`--background: ${preset.webLight.background.toLowerCase()};`);
      expect(css).toContain(`--radius: ${preset.radius};`);
      // Interactive fills must use a hue-matched tint rather than translucent foreground ink.
      for (const palette of [preset.webDark, preset.webLight]) {
        const fgBase = palette.foreground.slice(0, 7).toLowerCase();
        expect(palette.secondary.slice(0, 7).toLowerCase()).not.toBe(fgBase);
        expect(palette.accent.slice(0, 7).toLowerCase()).not.toBe(fgBase);
        expect(palette.sidebarAccent.slice(0, 7).toLowerCase()).not.toBe(fgBase);
      }
    }
  });

  const nonDefaultPresets = UI_THEME_PRESETS.filter((preset) => preset.id !== "default");
  const contrastPairs: [keyof ColorTokens, keyof ColorTokens][] = [
    ["foreground", "background"],
    ["foreground", "dialog"],
    ["cardForeground", "card"],
    ["popoverForeground", "popover"],
    ["foreground", "muted"],
    ["mutedForeground", "background"],
    ["mutedForeground", "card"],
    ["chatUserForeground", "chatUser"],
    ["primaryForeground", "primary"],
    ["sidebarForeground", "sidebar"],
    ["link", "background"],
    ["link", "card"],
  ];

  for (const preset of nonDefaultPresets) {
    describe.each([
      ["dark", preset.webDark],
      ["light", preset.webLight],
    ] as const)(`${preset.id} %s palette contrast`, (_mode, palette: ColorTokens) => {
      it.each(contrastPairs)("%s on %s meets WCAG AA (4.5:1)", (text, surface) => {
        expect(contrastRatio(palette[text], palette[surface])).toBeGreaterThanOrEqual(4.5);
      });
    });
  }
});

describe("custom theme builder", () => {
  it("recognizes custom as a valid theme selection", () => {
    expect(isUiThemeSelection("custom")).toBe(true);
    expect(isUiThemeSelection("nord")).toBe(true);
    expect(isUiThemeSelection("invalid")).toBe(false);
    expect(normalizeUiThemeSelection("custom")).toBe("custom");
    expect(normalizeUiThemeSelection("nope")).toBe("default");
  });

  it("derives readable dark and light palettes and nudges low-contrast accents to WCAG AA", () => {
    const custom = normalizeCustomTheme({
      dark: { background: "#0E1621", surface: "#1A2636", accent: "#1F3044" },
      light: { background: "#F8F6F2", surface: "#EAE4D8", accent: "#D8D2C5" },
      radius: "round",
    });
    const dark = webTokensForThemeSelection("custom", "dark", custom);
    const light = webTokensForThemeSelection("custom", "light", custom);

    expect(dark.background).toBe("#0E1621");
    expect(dark.card).toBe("#1A2636");
    expect(contrastRatio(dark.foreground, dark.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark.link, dark.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark.link, dark.card)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light.foreground, light.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light.link, light.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light.link, light.card)).toBeGreaterThanOrEqual(4.5);
    expect(tokensForThemeSelection("custom", "dark", custom).background).toBe("#0E1621");
    expect(mobileRadiusForSelection("custom", custom).group).toBe(20);
    expect(customThemeCssVars(custom, "dark")["--radius"]).toBe("1rem");
  });

  it("exports and parses JSON compatible with RAKAZO_THEME and rejects invalid input", () => {
    const seed = defaultCustomTheme("forest");
    const json = exportCustomThemeJson(seed);
    const parsed = parseCustomThemeJson(json);
    expect(parsed).toEqual(seed);

    const rakazoThemeJson = JSON.stringify({
      dark: { background: "#1A1714", card: "#28221D", link: "#E8B26A" },
      radius: "6px",
    });
    const fromInstance = parseCustomThemeJson(rakazoThemeJson);
    expect(fromInstance?.dark.background).toBe("#1A1714");
    expect(fromInstance?.dark.surface).toBe("#28221D");
    expect(fromInstance?.radius).toBe("sharp");

    expect(parseCustomThemeJson("not json")).toBeNull();
    expect(parseCustomThemeJson("{}")).toBeNull();
    expect(parseCustomThemeJson('{"dark":{"background":"red"}}')).toBeNull();
  });
});
