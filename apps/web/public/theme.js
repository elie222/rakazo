// Runs before first paint, as a file because the app's CSP blocks inline scripts.
(() => {
  const key = "rakazo.uiAppearance";
  let preference = "system";
  try {
    const stored = localStorage.getItem(key);
    if (stored === "system" || stored === "light" || stored === "dark") preference = stored;
  } catch {}
  const systemLight =
    typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches;
  const theme = preference === "system" ? (systemLight ? "light" : "dark") : preference;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  const uiThemeKey = "rakazo.uiTheme";
  const uiCustomCssKey = "rakazo.uiCustomThemeCss";
  const uiThemeBackgrounds = {
    default: { light: "#ffffff", dark: "#0a0a0a" },
    paper: { light: "#faf6f0", dark: "#141210" },
    nord: { light: "#f7f9fc", dark: "#141820" },
    forest: { light: "#f5f8f5", dark: "#101512" },
    dusk: { light: "#fbf7f9", dark: "#161217" },
    sharp: { light: "#ffffff", dark: "#0c0d10" },
  };
  let uiTheme = "default";
  try {
    const storedTheme = localStorage.getItem(uiThemeKey);
    if (
      storedTheme === "custom" ||
      (storedTheme && Object.hasOwn(uiThemeBackgrounds, storedTheme))
    ) {
      uiTheme = storedTheme;
    }
  } catch {}
  let themeColor =
    uiTheme === "custom" ? uiThemeBackgrounds.default[theme] : uiThemeBackgrounds[uiTheme][theme];
  if (uiTheme === "custom") {
    document.documentElement.dataset.uiTheme = "custom";
    try {
      const raw = localStorage.getItem(uiCustomCssKey);
      const parsed = raw ? JSON.parse(raw) : null;
      const vars = parsed && typeof parsed === "object" ? parsed[theme] : null;
      if (vars && typeof vars === "object") {
        const safe = /^(?:#[0-9a-f]{3,8}|\d+(?:\.\d+)?rem|rgba?\([0-9.,\s]+\))$/i;
        for (const [name, value] of Object.entries(vars)) {
          if (name.startsWith("--") && typeof value === "string" && safe.test(value)) {
            document.documentElement.style.setProperty(name, value);
          }
        }
        if (typeof vars["--background"] === "string" && safe.test(vars["--background"])) {
          themeColor = vars["--background"];
        }
      }
    } catch {}
  } else if (uiTheme !== "default") {
    document.documentElement.dataset.uiTheme = uiTheme;
  } else {
    delete document.documentElement.dataset.uiTheme;
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", themeColor);
  // macOS draws regular text at 420 (see --font-weight-normal); iPads report a Mac platform too.
  const nav = typeof navigator === "object" ? navigator : undefined;
  if (nav && /^Mac/.test(nav.platform || "") && !(nav.maxTouchPoints > 1)) {
    document.documentElement.dataset.os = "mac";
  }
})();
