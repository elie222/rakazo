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
    if (storedTheme && Object.prototype.hasOwnProperty.call(uiThemeBackgrounds, storedTheme)) {
      uiTheme = storedTheme;
    }
  } catch {}
  if (uiTheme !== "default") {
    document.documentElement.dataset.uiTheme = uiTheme;
  } else {
    delete document.documentElement.dataset.uiTheme;
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", uiThemeBackgrounds[uiTheme][theme]);
  // macOS draws regular text at 420 (see --font-weight-normal); iPads report a Mac platform too.
  const nav = typeof navigator === "object" ? navigator : undefined;
  if (nav && /^Mac/.test(nav.platform || "") && !(nav.maxTouchPoints > 1)) {
    document.documentElement.dataset.os = "mac";
  }
})();
