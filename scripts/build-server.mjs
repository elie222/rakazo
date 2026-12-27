#!/usr/bin/env node
// Bundle a server entrypoint into plain JavaScript so production boots skip compiling
// TypeScript. Usage: build-server.mjs src/index.ts [src/cli/other.ts ...] -> dist/*.js
//
// Workspace packages ship TypeScript source, so they are bundled in. Everything from
// node_modules stays external, but a bare specifier only resolves from the package that
// declares it (pnpm keeps dependencies strict), not from dist/. Each one is therefore
// rewritten to the relative path of the file it resolves to from its importer.
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { promptSourceVersion } from "../packages/core/src/node/prompt-source-version.ts";
import {
  buildChartRuntime,
  buildPageLibrary,
  buildPageRuntime,
} from "../packages/page-kit/src/runtime-build.ts";

const builtins = new Set(builtinModules);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const promptVersion = promptSourceVersion(repoRoot);
const isCli = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
const cliArgs = isCli ? process.argv.slice(2) : [];
const skipViewerRuntimes = isCli && cliArgs.includes("--no-viewer-runtimes");
const [pageRuntime, chartRuntime, d3, three] = skipViewerRuntimes
  ? [null, null, null, null]
  : await Promise.all([
      buildPageRuntime(),
      buildChartRuntime(),
      buildPageLibrary("d3"),
      buildPageLibrary("three"),
    ]);

/** esbuild options for bundling `entry` into `outfile`, shared with the lazy-vendor check. */
export function serverBuildOptions(entry, outfile) {
  return {
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: true,
    // Stack traces need only the mappings; embedded sources would sit in every process's heap.
    sourcesContent: false,
    define: {
      __RAKAZO_PROMPT_SOURCE_VERSION__: JSON.stringify(promptVersion),
      ...(pageRuntime !== null ? { __RAKAZO_PAGE_RUNTIME__: JSON.stringify(pageRuntime) } : {}),
      ...(d3 !== null && three !== null
        ? { __RAKAZO_PAGE_LIBRARIES__: JSON.stringify({ d3, three }) }
        : {}),
      ...(chartRuntime !== null ? { __RAKAZO_CHART_RUNTIME__: JSON.stringify(chartRuntime) } : {}),
    },
    // No "module" condition: resolve externals the way Node will.
    conditions: ["node"],
    logLevel: "warning",
    plugins: [
      {
        name: "external-node-modules",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, async (args) => {
            // A Windows entry point (D:\...) also starts with neither "." nor "/".
            if (args.pluginData?.inner || args.kind === "entry-point") return undefined;
            if (args.path.startsWith("node:") || builtins.has(args.path)) {
              return { path: args.path, external: true };
            }
            if (args.path.startsWith("@rakazo/")) return undefined;
            const resolved = await builder.resolve(args.path, {
              kind: args.kind,
              resolveDir: args.resolveDir,
              importer: args.importer,
              pluginData: { inner: true },
            });
            if (resolved.errors.length > 0) return { errors: resolved.errors };
            let relative = path.relative(path.dirname(outfile), resolved.path);
            if (!relative.startsWith(".")) relative = `./${relative}`;
            return { path: relative.split(path.sep).join("/"), external: true };
          });
        },
      },
    ],
  };
}

if (isCli) {
  const entries = cliArgs.filter((arg) => arg !== "--no-viewer-runtimes");
  await Promise.all(
    entries.map((entry) => {
      const outfile = path.resolve("dist", path.relative("src", entry).replace(/\.ts$/, ".js"));
      return build(serverBuildOptions(entry, outfile));
    }),
  );
}
