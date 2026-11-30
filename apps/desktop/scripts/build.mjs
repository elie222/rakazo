import path from "node:path";
import { build } from "esbuild";
import { desktopLocaleCatalogFiles, emitDesktopLocaleCatalogs } from "./locale-catalogs.ts";

const root = path.resolve(import.meta.dirname, "..");

// Zod's main barrel re-exports all validation locales; the desktop main process only uses English.
const zodEnglishLocaleOnly = {
  name: "zod-english-locale-only",
  setup(pluginBuild) {
    pluginBuild.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.(?:js|cjs)$/ }, () => ({
      contents: 'export { default as en } from "./en.js";\n',
      loader: "js",
    }));
  },
};

const localeTags = await emitDesktopLocaleCatalogs(path.join(root, "dist", "locales"));

// A plain-HTTP tunnel host list must be a list of dot-prefixed host suffixes when set,
// like RAKAZO_PASSKEY_RP_ID must be a domain (see src/main/auth/passkeys.ts).
// A lone "." is invalid: a URL keeps a trailing dot, so it would match any host.
const plainHttpHostsRaw = process.env.RAKAZO_DESKTOP_PLAIN_HTTP_HOSTS ?? "";
const plainHttpHostEntries = plainHttpHostsRaw
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry !== "");
if (
  plainHttpHostEntries.length > 0 &&
  !plainHttpHostEntries.every((entry) => entry.startsWith(".") && entry.length > 1)
) {
  throw new Error(
    "RAKAZO_DESKTOP_PLAIN_HTTP_HOSTS entries must be dot-prefixed host suffixes, e.g. .example.com",
  );
}

const result = await build({
  absWorkingDir: root,
  entryPoints: ["src/main/main.ts"],
  outfile: path.join(root, "dist", "main.js"),
  bundle: true,
  charset: "utf8",
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  metafile: true,
  plugins: [zodEnglishLocaleOnly, desktopLocaleCatalogFiles(localeTags)],
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  external: ["electron", "electron-updater", "koffi", "@sentry/electron"],
  // Only the release workflow's builds report errors; local and agent builds never do.
  define: {
    "process.env.RAKAZO_DESKTOP_RELEASE": JSON.stringify(process.env.RAKAZO_DESKTOP_RELEASE ?? ""),
    // Self-hosted builds associated with their own passkey domain (see src/main/auth/passkeys.ts).
    "process.env.RAKAZO_PASSKEY_RP_ID": JSON.stringify(process.env.RAKAZO_PASSKEY_RP_ID ?? ""),
    // Build-time plain-HTTP tunnel host suffixes (see network-host.ts in @rakazo/contracts).
    "process.env.RAKAZO_DESKTOP_PLAIN_HTTP_HOSTS": JSON.stringify(plainHttpHostsRaw),
  },
});

const leakedCatalogs = Object.keys(result.metafile.inputs).filter(
  // en.ts is the fork's English brand-replacement table, bundled on purpose; the other
  // catalogs must stay in the packaged JSON files the runtime loads on demand.
  (file) =>
    (file.includes("src/main/locales/") && !file.endsWith("src/main/locales/en.ts")) ||
    file.endsWith("src/main/locale-catalogs.ts"),
);
if (leakedCatalogs.length > 0) {
  throw new Error(`desktop main.js includes locale catalogs:\n${leakedCatalogs.join("\n")}`);
}

// An installed page app's main process: launch.ts loads it instead of main.js inside such an app.
await build({
  absWorkingDir: root,
  entryPoints: ["src/main/page-app.ts"],
  outfile: path.join(root, "dist", "page-app.js"),
  bundle: true,
  charset: "utf8",
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  plugins: [zodEnglishLocaleOnly, desktopLocaleCatalogFiles(localeTags)],
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  external: ["electron", "electron-updater", "koffi", "@sentry/electron"],
  define: {
    "process.env.RAKAZO_DESKTOP_RELEASE": JSON.stringify(process.env.RAKAZO_DESKTOP_RELEASE ?? ""),
  },
});

// The entry Electron starts: turns on the compile cache, then loads the bundle above.
await build({
  absWorkingDir: root,
  entryPoints: ["src/main/launch.ts"],
  outfile: path.join(root, "dist", "launch.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["./main.js", "./page-app.js", "electron"],
});
