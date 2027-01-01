#!/usr/bin/env node
// Bundle a server entrypoint into plain JavaScript so production boots skip compiling
// TypeScript. Usage: build-server.mjs src/index.ts [src/cli/other.ts ...] -> dist/*.js
//
// Workspace packages ship TypeScript source, so they are bundled in. Everything from
// node_modules stays external, but a bare specifier only resolves from the package that
// declares it (pnpm keeps dependencies strict), not from dist/. Each one is therefore
// rewritten to the relative path of the file it resolves to from its importer.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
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
    // Names the files written to disk, which the result only lists with `write: false`.
    builder.initialOptions.metafile = true;
    const toAscii = (code) =>
      code.replace(
        /[^\0-\x7f]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    const isScript = (file) => /\.m?js$/.test(file);
    builder.onEnd((result) => {
      if (result.errors.length > 0) return;
      if (!result.outputFiles) {
        for (const file of Object.keys(result.metafile.outputs)) {
          if (isScript(file)) writeFileSync(file, toAscii(readFileSync(file, "utf8")));
        }
        return;
      }
      for (const file of result.outputFiles) {
        if (isScript(file.path)) file.contents = Buffer.from(toAscii(file.text));
      }
    });
  },
};

/**
 * Prisma decodes its parameter graph (which arguments of which query become SQL parameters) into
 * one object per edge when a client is created: over 130,000 of them for this schema, about 30 MB
 * that lives as long as the process. This keeps the graph as the bytes it ships as and reads an
 * edge when a query asks for it. Edges are few per node, so a scan costs about a microsecond.
 */
const COMPACT_PARAM_GRAPH = `
class CompactGraph {
  constructor(schema) {
    this.strings = schema.strings;
    this.bytes = typeof schema.graph === "string" ? Buffer.from(schema.graph, "base64url") : schema.graph;
    this.at = 0;
    const inputs = this.varint(), outputs = this.varint(), roots = this.varint();
    this.inputs = new Uint32Array(inputs);
    this.outputs = new Uint32Array(outputs);
    for (let n = 0; n < inputs; n++) {
      this.inputs[n] = this.at;
      for (let left = this.varint(); left > 0; left--) {
        this.varint(); this.at += 2; this.varint(); this.varint(); this.at += 1;
      }
    }
    for (let n = 0; n < outputs; n++) {
      this.outputs[n] = this.at;
      for (let left = this.varint(); left > 0; left--) { this.varint(); this.varint(); this.varint(); }
    }
    this.roots = {};
    for (let n = 0; n < roots; n++) {
      const name = this.strings[this.varint()];
      this.roots[name] = { argsNodeId: this.optional(), outputNodeId: this.optional() };
    }
  }
  varint() {
    let value = 0, shift = 0, byte;
    do { byte = this.bytes[this.at++]; value |= (byte & 127) << shift; shift += 7; } while (byte >= 128);
    return value;
  }
  optional() { const value = this.varint(); return value === 0 ? undefined : value - 1; }
  inputEdge(node, key) {
    this.at = this.inputs[node];
    for (let left = this.varint(); left > 0; left--) {
      const found = this.varint() === key;
      const scalarMask = this.bytes[this.at] | (this.bytes[this.at + 1] << 8);
      this.at += 2;
      const childNodeId = this.optional(), enumNameIndex = this.optional(), flags = this.bytes[this.at++];
      if (found) return { flags, childNodeId, scalarMask, enumNameIndex };
    }
  }
  outputEdge(node, key) {
    this.at = this.outputs[node];
    for (let left = this.varint(); left > 0; left--) {
      const found = this.varint() === key;
      const argsNodeId = this.optional(), outputNodeId = this.optional();
      if (found) return { argsNodeId, outputNodeId };
    }
  }
}
`;

/** Replace the one match of `pattern`, or fail the build: a Prisma upgrade moved what it matches. */
function replaceOnce(source, pattern, replacement, what) {
  const parts = source.split(pattern);
  if (parts.length !== 2)
    throw new Error(`Prisma changed: ${what} matched ${parts.length - 1} times`);
  return parts[0] + replacement + parts[1];
}

export function compactPrismaRuntime(source) {
  const replace = (from, to, what) => {
    source = replaceOnce(source, from, to, what);
  };
  replace(
    /function \w+\(\w\)\{return new \w+\(\w\)\.deserialize\(\)\}/,
    COMPACT_PARAM_GRAPH,
    "graph decoder",
  );
  replace(
    /static deserialize\(t,r\)\{let n=\w+\(t\);return new e\(n,r\)\}/,
    "static deserialize(t,r){return new e(new CompactGraph(t),r)}",
    "ParamGraph.deserialize",
  );
  replace("t>=this.#e.inputNodes.length", "t>=this.#e.inputs.length", "inputNode");
  replace("t>=this.#e.outputNodes.length", "t>=this.#e.outputs.length", "outputNode");
  replace(
    "let n=this.#e.inputNodes[t.id];if(!n)return;let i=this.#t.get(r);if(i===void 0)return;let o=n.edges[i];if(o)return{flags:o.flags,childNodeId:o.childNodeId,scalarMask:o.scalarMask??0,enumNameIndex:o.enumNameIndex}",
    "let i=this.#t.get(r);if(i!==void 0)return this.#e.inputEdge(t.id,i)",
    "inputEdge",
  );
  replace(
    "let n=this.#e.outputNodes[t.id];if(!n)return;let i=this.#t.get(r);if(i===void 0)return;let o=n.edges[i];if(o)return{argsNodeId:o.argsNodeId,outputNodeId:o.outputNodeId}",
    "let i=this.#t.get(r);if(i!==void 0)return this.#e.outputEdge(t.id,i)",
    "outputEdge",
  );
  return source;
}

/**
 * Prisma ships its WASM compiler and parameter graph as base64 inside JavaScript. V8 then holds the
 * text twice, as source and as a string, for as long as the process runs. Write both next to the
 * bundle as binary files instead, and read them once.
 */
const PRISMA_RUNTIME = /@prisma[\\/]client[\\/]runtime[\\/]client\.m?js$/;
const compactPrisma = {
  name: "compact-prisma",
  setup(builder) {
    const assets = new Map();
    builder.onResolve({ filter: /^prisma-asset:/ }, (args) => ({
      path: args.path.slice("prisma-asset:".length),
      namespace: "prisma-asset",
    }));
    builder.onLoad({ filter: /.*/, namespace: "prisma-asset" }, (args) => ({
      contents: assets.get(args.path),
      loader: "file",
    }));
    builder.onLoad({ filter: /generated[\\/]prisma[\\/]internal[\\/]class\.ts$/ }, async (args) => {
      let source = readFileSync(args.path, "utf8");
      const graph = /graph: +"([\w-]+)"/.exec(source)?.[1];
      const wasm = /import\("(@prisma\/client\/runtime\/[\w.]+\.wasm-base64\.mjs)"\)/.exec(
        source,
      )?.[1];
      if (!graph || !wasm)
        throw new Error("Prisma changed: no graph or WASM compiler in the client");
      const file = await builder.resolve(wasm, {
        kind: "dynamic-import",
        resolveDir: path.dirname(args.path),
        pluginData: { inner: true },
      });
      assets.set("param-graph.bin", Buffer.from(graph, "base64url"));
      assets.set(
        "query-compiler.wasm",
        Buffer.from((await import(pathToFileURL(file.path).href)).wasm, "base64"),
      );
      source = replaceOnce(source, `"${graph}"`, "readPrismaAsset(paramGraphFile)", "graph");
      source = replaceOnce(
        source,
        /const \{ wasm \} = await import\([^)]+\)\s+return await decodeBase64AsWasm\(wasm\)/,
        "return new WebAssembly.Module(readPrismaAsset(queryCompilerFile))",
        "WASM loader",
      );
      return {
        contents: `import { readFileSync as readPrismaFile } from "node:fs";
import paramGraphFile from "prisma-asset:param-graph.bin";
import queryCompilerFile from "prisma-asset:query-compiler.wasm";
const readPrismaAsset = (file: string) => readPrismaFile(new URL(file, import.meta.url));
${source}`,
        loader: "ts",
        resolveDir: path.dirname(args.path),
      };
    });
    builder.onLoad({ filter: PRISMA_RUNTIME }, (args) => ({
      contents: compactPrismaRuntime(readFileSync(args.path, "utf8")),
      loader: "js",
    }));
  },
};

/** esbuild options for bundling `entry` into `outfile`, shared with the lazy-vendor check. */
export function serverBuildOptions(entry, outfile) {
  return {
    entryPoints: [entry],
    // Code behind an import() goes to its own file. In one file, esbuild moves that code's package
    // imports to the top, so every process would load them at startup. Chunks sit next to the entry
    // because package paths and import.meta.url are relative to it.
    outdir: path.dirname(outfile),
    entryNames: path.parse(outfile).name,
    outExtension: { ".js": path.extname(outfile) },
    chunkNames: `${path.parse(outfile).name}-[hash]`,
    splitting: true,
    bundle: true,
    minifyWhitespace: true,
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
      compactPrisma,
      {
        name: "external-node-modules",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, async (args) => {
            // A Windows entry point (D:\...) also starts with neither "." nor "/".
            if (args.pluginData?.inner || args.kind === "entry-point") return undefined;
            if (args.path.startsWith("prisma-asset:")) return undefined;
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
            // Bundled so that compactPrisma can change it, from the ESM build: a bundled CommonJS file
            // could not require the packages that stay external.
            if (PRISMA_RUNTIME.test(resolved.path))
              return { path: resolved.path.replace(/\.js$/, ".mjs") };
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
  // Chunk names change with their content, so an earlier build would leave its own behind.
  rmSync("dist", { recursive: true, force: true });
  await Promise.all(
    entries.map((entry) => {
      const outfile = path.resolve("dist", path.relative("src", entry).replace(/\.ts$/, ".js"));
      return build(serverBuildOptions(entry, outfile));
    }),
  );
}
