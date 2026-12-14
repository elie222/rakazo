import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * The page runtime (React and the kit) as one classic script. The viewer's
 * policy allows only inline scripts, so hosts fetch this text and inline it into the page.
 */
export function buildPageRuntime(): Promise<string> {
  return buildViewerRuntime("@autobots/page-kit/runtime");
}

export function buildChartRuntime(): Promise<string> {
  return buildViewerRuntime("@autobots/core/chart-runtime");
}

async function buildViewerRuntime(entry: string): Promise<string> {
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
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const [output] = result.outputFiles;
  if (!output) throw new Error(`The runtime build for ${entry} produced no output.`);
  return output.text;
}
