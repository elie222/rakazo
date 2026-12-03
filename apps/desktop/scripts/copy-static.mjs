import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// tsc only emits the TypeScript sources; the preload bridges and the setup
// window's static assets have to be copied into dist alongside them.
const STATIC_FILES = [
  "preload/preload.cjs",
  "preload/setup-preload.cjs",
  "preload/notch-preload.cjs",
  "preload/page-app-preload.cjs",
  "page-app-renderer/page-app-shell.html",
  "page-app-renderer/page-app-shell.css",
  "page-app-renderer/page-app-shell.js",
  "notch-renderer/notch.html",
  "notch-renderer/notch.css",
  "setup-renderer/setup.html",
  "setup-renderer/setup.css",
  "setup-renderer/setup.js",
];
const TOKENS_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/ui-tokens/src/tokens.css",
);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const UI_WEB = path.resolve(root, "../../packages/ui-web/src");

await mkdir(dist, { recursive: true });
await Promise.all([
  ...STATIC_FILES.map((file) =>
    copyFile(path.join(root, "src", file), path.join(dist, path.basename(file))),
  ),
  copyFile(TOKENS_FILE, path.join(dist, "tokens.css")),
  // The app's own avatar sheets, as they are: the Notch draws the same motion. The first one
  // imports the tokens, which the page links itself.
  copyFile(path.join(UI_WEB, "bot-avatar.css"), path.join(dist, "bot-avatar.css")),
  readFile(path.join(UI_WEB, "logo-avatar.css"), "utf8").then((css) =>
    writeFile(path.join(dist, "logo-avatar.css"), css.replace(/^@import [^;]+;\n/, "")),
  ),
]);
