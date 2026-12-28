import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { pageViewerDocument, withSandboxedArtifactCsp } from "@rakazo/core/page-viewer";
import { build } from "esbuild";
import { buildPageRuntime } from "../src/runtime-build.ts";

// Only the JSON boot argument varies at read time. Keep the runtime and its CSP in the signed app.
const boot = { code: "", theme: "light", errorTitle: "Couldn’t show this page." } as const;
const {
  outputFiles: [adapter],
} = await build({
  entryPoints: [fileURLToPath(new URL("./blood-lists.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "safari16",
  minify: true,
});
if (!adapter) throw new Error("Missing page lists adapter.");
const html = withSandboxedArtifactCsp(
  pageViewerDocument({ lists: true, runtime: await buildPageRuntime(), ...boot }),
);
const parts = html.split(JSON.stringify(boot));
if (parts.length !== 2) throw new Error("Expected one page bootstrap argument.");
await writeFile(
  process.argv[2]!,
  JSON.stringify({ prefix: parts[0], suffix: parts[1], lists: adapter.text, boot }),
);
