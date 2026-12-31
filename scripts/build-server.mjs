#!/usr/bin/env node
// Bundle a server entrypoint into plain JavaScript so production boots skip compiling
// TypeScript. Usage: build-server.mjs src/index.ts [src/cli/other.ts ...] -> dist/*.js
//
// Workspace packages ship TypeScript source, so they are bundled in. Everything from
// node_modules stays external, but a bare specifier only resolves from the package that
// declares it (pnpm keeps dependencies strict), not from dist/. Each one is therefore
// rewritten to the relative path of the file it resolves to from its importer.
import { readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { promptSourceVersion } from "../packages/core/src/node/prompt-source-version.ts";
import { buildChartRuntime, buildPageRuntime } from "../packages/page-kit/src/runtime-build.ts";

const builtins = new Set(builtinModules);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const promptVersion = promptSourceVersion(repoRoot);
const isCli = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
const cliArgs = isCli ? process.argv.slice(2) : [];
const skipViewerRuntimes = isCli && cliArgs.includes("--no-viewer-runtimes");
const [pageRuntime, chartRuntime] = skipViewerRuntimes
  ? [null, null]
  : await Promise.all([buildPageRuntime(), buildChartRuntime()]);

/**
 * V8 keeps a script's source for as long as the process runs, at two bytes a character once any
 * is outside ASCII. esbuild escapes those in strings but leaves them in regular expressions and
 * comments, where the escape means the same.
 */
const asciiOutput = {
  name: "ascii-output",
  setup(builder) {
    const { outfile } = builder.initialOptions;
    const toAscii = (code) =>
      code.replace(
        /[^\0-\x7f]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    builder.onEnd((result) => {
      if (result.errors.length > 0) return;
      if (!result.outputFiles) {
        writeFileSync(outfile, toAscii(readFileSync(outfile, "utf8")));
        return;
      }
      for (const file of result.outputFiles) {
        if (file.path.endsWith(".js")) file.contents = Buffer.from(toAscii(file.text));
      }
    });
  },
};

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
      ...(chartRuntime !== null ? { __RAKAZO_CHART_RUNTIME__: JSON.stringify(chartRuntime) } : {}),
    },
    // No "module" condition: resolve externals the way Node will.
    conditions: ["node"],
    logLevel: "warning",
    plugins: [
      asciiOutput,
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
