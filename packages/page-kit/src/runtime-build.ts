import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * The page runtime (React and the kit) as one classic script. The viewer's
 * policy allows only inline scripts, so hosts fetch this text and inline it into the page.
 */
export function buildPageRuntime(): Promise<string> {
  return buildViewerRuntime("@rakazo/page-kit/runtime");
}

export function buildChartRuntime(): Promise<string> {
  return buildViewerRuntime("@rakazo/core/chart-runtime");
}

/** The street map library, sent only to a page that shows a map. */
export async function buildMapRuntime(): Promise<string> {
  const [worker, css] = await Promise.all([
    buildViewerRuntime("maplibre-gl/dist/maplibre-gl-worker.mjs"),
    readFile(require.resolve("maplibre-gl/dist/maplibre-gl.css"), "utf8"),
  ]);
  return buildViewerRuntime("@rakazo/page-kit/map-runtime", {
    __MAP_WORKER__: JSON.stringify(worker),
    __MAP_CSS__: JSON.stringify(css),
    // The library looks for its worker beside itself; map-runtime.ts gives it one.
    "import.meta.url": '""',
  });
}

async function buildViewerRuntime(
  entry: string,
  define: Record<string, string> = {},
): Promise<string> {
  // Imported on use: a server bundle inlines the built runtime and never loads the bundler.
  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: [require.resolve(entry)],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2020", "safari15"],
    minify: true,
    jsx: "automatic",
    legalComments: "eof",
    define: { "process.env.NODE_ENV": '"production"', ...define },
    logLevel: "silent",
  });
  const [output] = result.outputFiles;
  if (!output) throw new Error(`The runtime build for ${entry} produced no output.`);
  return output.text;
}
