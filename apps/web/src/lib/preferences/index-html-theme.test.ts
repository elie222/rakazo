import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  UI_THEME_PRESETS,
  webDarkTokens,
  webLightTokens,
  webTokensForTheme,
} from "@rakazo/ui-tokens";
import { describe, expect, it } from "vitest";

// index.html sets theme-color before any module loads, so it cannot import the
// tokens; this pins its fallbacks to the web palette instead.
describe("index.html theme bootstrap", () => {
  const read = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const html = read("../../../index.html");
  const script = read("../../../public/theme.js");

  it("uses the web background tokens for theme-color across all presets", () => {
    expect(html).toContain(
      `<meta name="theme-color" content="${webDarkTokens.background.toLowerCase()}" />`,
    );
    for (const preset of UI_THEME_PRESETS) {
      const light = webTokensForTheme(preset.id, "light").background.toLowerCase();
      const dark = webTokensForTheme(preset.id, "dark").background.toLowerCase();
      expect(script).toContain(`${preset.id}: { light: "${light}", dark: "${dark}" }`);
    }
    expect(script).toContain(webLightTokens.background.toLowerCase());
  });

  it("applies stored uiTheme and ignores unknown values before first paint", () => {
    const runWith = (storage: Record<string, string>) => {
      const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string> };
      let themeColor: string | null = null;
      const run = new Function("document", "navigator", "localStorage", "matchMedia", script);
      run(
        {
          documentElement: root,
          querySelector: () => ({
            setAttribute: (_name: string, value: string) => {
              themeColor = value;
            },
          }),
        },
        { platform: "Win32", maxTouchPoints: 0 },
        { getItem: (key: string) => storage[key] ?? null },
        () => ({ matches: false }),
      );
      return { root, themeColor };
    };

    const paper = runWith({ "rakazo.uiAppearance": "light", "rakazo.uiTheme": "paper" });
    expect(paper.root.dataset.theme).toBe("light");
    expect(paper.root.dataset.uiTheme).toBe("paper");
    expect(paper.themeColor).toBe(webTokensForTheme("paper", "light").background.toLowerCase());

    const invalid = runWith({ "rakazo.uiTheme": "not-a-theme" });
    expect(invalid.root.dataset.uiTheme).toBeUndefined();
    expect(invalid.themeColor).toBe(webDarkTokens.background.toLowerCase());

    const props: Record<string, string> = {};
    const customRoot = {
      dataset: {} as Record<string, string>,
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => {
          props[k] = v;
        },
      },
    };
    let customMeta: string | null = null;
    const runCustom = new Function("document", "navigator", "localStorage", "matchMedia", script);
    runCustom(
      {
        documentElement: customRoot,
        querySelector: () => ({
          setAttribute: (_name: string, value: string) => {
            customMeta = value;
          },
        }),
      },
      { platform: "Win32", maxTouchPoints: 0 },
      {
        getItem: (key: string) =>
          ({
            "rakazo.uiAppearance": "dark",
            "rakazo.uiTheme": "custom",
            "rakazo.uiCustomThemeCss": JSON.stringify({
              dark: {
                "--background": "#101824",
                "--radius": "1rem",
                "--unsafe": "url(javascript:alert(1))",
              },
            }),
          })[key] ?? null,
      },
      () => ({ matches: false }),
    );
    expect(customRoot.dataset.uiTheme).toBe("custom");
    expect(props["--background"]).toBe("#101824");
    expect(props["--radius"]).toBe("1rem");
    expect(props["--unsafe"]).toBeUndefined();
    expect(customMeta).toBe("#101824");
  });

  it("loads the bootstrap as a file so the CSP needs no inline scripts", () => {
    expect(html).toContain('<script src="/theme.js"></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it.each([
    ["MacIntel", 0, "mac"],
    ["MacIntel", 5, undefined],
    ["Win32", 0, undefined],
    ["Linux x86_64", 0, undefined],
  ] as const)("flags macOS (%s, %i touch points) for its regular weight", (platform, touch, os) => {
    const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string> };
    const run = new Function("document", "navigator", "localStorage", "matchMedia", script);
    run(
      { documentElement: root, querySelector: () => null },
      { platform, maxTouchPoints: touch },
      { getItem: () => null },
      () => ({ matches: false }),
    );
    expect(root.dataset.os).toBe(os);
  });

  it("raises regular text to 420 only on macOS", () => {
    const css = read("../../../../../packages/ui-web/src/styles.css");
    expect(css).toMatch(/:root\[data-os="mac"\] \{\s*--font-weight-normal: 420;\s*\}/);
    expect(read("../../styles.css")).toContain("font-weight: var(--font-weight-normal);");
  });
});
