import type { PageLibrary } from "@rakazo/core/page-viewer";

/**
 * The page runtime (React and the kit) as one classic script. The viewer's
 * policy allows only inline scripts, so hosts fetch this text and inline it into the page.
 */
export function buildPageRuntime(): Promise<string> {
  return buildViewerRuntime("@rakazo/page-kit/runtime");
}

/** A library as a script that comes before the runtime, for the pages that import it. */
export function buildPageLibrary(name: PageLibrary): Promise<string> {
  const entry = name === "d3" ? "@rakazo/page-kit/d3" : name;
  return buildViewerRuntime(entry, `RakazoPageLibraries.${name}`);
}

export function buildChartRuntime(): Promise<string> {
  return buildViewerRuntime("@rakazo/core/chart-runtime");
}

async function buildViewerRuntime(entry: string, globalName?: string): Promise<string> {
  // Imported on use: a server bundle inlines the built runtime and never loads the bundler.
  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: [entry],
    absWorkingDir: import.meta.dirname,
    bundle: true,
    write: false,
    format: "iife",
    globalName,
    platform: "browser",
    target: ["es2020", "safari15"],
    minify: true,
    jsx: "automatic",
    legalComments: "eof",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const [output] = result.outputFiles;
  if (!output) throw new Error(`The runtime build for ${entry} produced no output.`);
  return output.text;
}
