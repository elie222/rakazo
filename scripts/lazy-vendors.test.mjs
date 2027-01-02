// Optional vendor SDKs must load through dynamic import() only when configured (AGENTS.md).
// Bundles each server entry point the way production does and fails if a listed SDK is
// imported by the files that load at startup: the entry and the chunks it imports statically.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { compactPrismaRuntime, serverBuildOptions } from "./build-server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRIES = [
  "apps/api/src/index.ts",
  "apps/worker/src/index.ts",
  "infra/sandboxes/supervisor/src/index.ts",
  "infra/updater/src/index.ts",
];
// @chat-adapter/state-memory is left out: it is the Chat SDK's own in-memory state, which
// every messaging platform needs, not a vendor.
const OPTIONAL_VENDORS =
  /^(@aws-sdk\/.+|@azure\/.+|@daytona\/sdk|@e2b\/desktop|@exedev\/sdk|novita-sandbox|@composio\/core|@stripe\/link-sdk|@chat-adapter\/(slack|teams|telegram|whatsapp)|@boatdev\/sdk|@boxd-sh\/sdk|@insforge\/instabox-sdk|@onecli-sh\/sdk|@1password\/sdk|chat-adapter-sendblue|@linqapp\/chat-sdk-adapter|@axiomhq\/js|@sentry\/node|@alicloud\/.+|@darabonba\/typescript|@kubernetes\/client-node|@larksuiteoapi\/node-sdk|@photon-ai\/chat-adapter-imessage|disk|mppx|railway|@opentelemetry\/(api|sdk-trace|resources|exporter-.+))$/;
// Packages the bundles load through import() that are not vendor SDKs: an image library, the
// HTML parser, the auth library's own SCIM plugin, the email parser and DKIM check for inbound
// mail, the renderer for outbound mail, the WebRTC and Opus libraries for live calls, and the
// database client, which is also imported statically.
const LAZY_NON_VENDORS = [
  "sharp",
  "jsdom",
  "@better-auth/scim",
  "postal-mime",
  "mailauth",
  "react-email",
  "werift",
  "libopus-wasm",
  "@prisma/client",
  "smol-toml",
];
// Known static imports still to make lazy. Remove an entry once its SDK loads on demand.
const PENDING = ["@chat-adapter/telegram", "@chat-adapter/whatsapp"];

// Large packages a server uses rarely, held to the same rule so every process does not load them.
const ON_DEMAND = ["jsdom", "esbuild", "react-email"];

// Vendor SDKs each server loads at startup: Map<entry, Set<vendor>>.
const staticVendors = new Map();
// Characters outside ASCII left in each bundle: Map<entry, number>.
const nonAscii = new Map();
// Every package a bundle loads through import(), across all entries.
const dynamicPackages = new Set();
for (const entry of ENTRIES) {
  const options = serverBuildOptions(path.join(root, entry), path.join(root, "dist/check.js"));
  const { metafile, outputFiles } = await build({
    ...options,
    absWorkingDir: root,
    write: false,
    sourcemap: false,
    metafile: true,
    logLevel: "silent",
  });
  const found = new Set();
  const atStartup = startupOutputs(metafile.outputs, "dist/check.js");
  for (const [file, output] of Object.entries(metafile.outputs)) {
    for (const edge of output.imports ?? []) {
      if (!edge.external) continue;
      const name = packageName(edge.path);
      if (edge.kind === "dynamic-import" && edge.path.includes("node_modules/")) {
        dynamicPackages.add(name);
      }
      // A require() call loads its package at startup just like a static import.
      if (edge.kind !== "import-statement" && edge.kind !== "require-call") continue;
      if (!atStartup.has(file)) continue;
      if (OPTIONAL_VENDORS.test(name) || ON_DEMAND.includes(name)) found.add(name);
    }
  }
  staticVendors.set(entry, found);
  const scripts = outputFiles.filter((file) => file.path.endsWith(".js"));
  nonAscii.set(entry, scripts.flatMap((file) => file.text.match(/[^\0-\x7f]/g) ?? []).length);
}

for (const [entry, found] of staticVendors) {
  test(`${entry} loads optional vendor SDKs and rarely used packages only through import()`, () => {
    assert.deepEqual(
      [...found].filter((name) => !PENDING.includes(name)),
      [],
    );
  });
}

test("server bundles are plain ASCII, which V8 keeps in half the memory", () => {
  assert.deepEqual(
    [...nonAscii].filter(([, count]) => count > 0),
    [],
  );
});

test("every pending vendor SDK is still statically imported somewhere", () => {
  // Narrower entry points (the supervisor and updater never load the messaging SDKs), so
  // debt is tracked across all entries, not per entry.
  const anywhere = new Set();
  for (const found of staticVendors.values()) {
    for (const name of found) anywhere.add(name);
  }
  assert.deepEqual(
    PENDING.filter((name) => !anywhere.has(name)),
    [],
    "Now loaded on demand; remove from PENDING",
  );
});

test("every package loaded on demand is a listed vendor SDK or a known non-vendor", () => {
  // A vendor SDK missing from OPTIONAL_VENDORS could become a static import unnoticed, also when
  // another bundle already imports it statically.
  assert.deepEqual(
    [...dynamicPackages]
      .filter((name) => !OPTIONAL_VENDORS.test(name) && !LAZY_NON_VENDORS.includes(name))
      .sort(),
    [],
    "Add the SDK to OPTIONAL_VENDORS, or a non-vendor package to LAZY_NON_VENDORS",
  );
  assert.deepEqual(
    LAZY_NON_VENDORS.filter((name) => !dynamicPackages.has(name)),
    [],
    "No longer loaded on demand; remove from LAZY_NON_VENDORS",
  );
});

test("Prisma's compact parameter graph answers like the decoder it replaces", () => {
  const db = path.join(root, "packages/db");
  const runtime = readFileSync(
    path.join(db, "node_modules/@prisma/client/runtime/client.mjs"),
    "utf8",
  );
  const client = readFileSync(path.join(db, "src/generated/prisma/internal/class.ts"), "utf8");
  const graph = /graph: +"([\w-]+)"/.exec(client)[1];
  const strings = JSON.parse(JSON.parse(/strings: JSON\.parse\((".*")\)/.exec(client)[1]));
  const shipped = paramGraph(runtime).deserialize({ strings, graph });
  const compact = paramGraph(compactPrismaRuntime(runtime)).deserialize({ strings, graph });

  let edges = 0;
  const same = (ask) => {
    const expected = ask(shipped);
    if (expected) edges++;
    assert.equal(JSON.stringify(ask(compact)), JSON.stringify(expected));
  };
  for (const key of strings) same((from) => from.root(key));
  // Every node, each asked for a different eleventh of the names in the schema.
  for (let id = 0; shipped.inputNode(id) || shipped.outputNode(id); id++) {
    same((from) => from.inputNode(id));
    same((from) => from.outputNode(id));
    for (let at = id % 11; at < strings.length; at += 11) {
      same((from) => from.inputEdge(from.inputNode(id), strings[at]));
      same((from) => from.outputEdge(from.outputNode(id), strings[at]));
    }
  }
  assert.ok(edges > 1000, `only ${edges} edges compared`);
});

/** The parameter graph class inside Prisma's runtime, which does not export it. */
function paramGraph(source) {
  const compact = source.indexOf("class CompactGraph");
  const start =
    compact >= 0
      ? compact
      : source.search(/function \w+\(\w\)\{return new \w+\(\w\)\.deserialize\(\)\}/);
  const last = "getString(t){return this.#e.strings[t]}}";
  const code = source.slice(start, source.indexOf(last, start) + last.length);
  const name = /var (\w+)=class \w+\{#e;#t;#r;/.exec(code)[1];
  return new Function(`${code};return ${name}`)();
}

/** The entry file and the chunks it imports statically, directly or through another chunk. */
function startupOutputs(outputs, entry) {
  const reached = new Set([entry]);
  for (const file of reached) {
    for (const edge of outputs[file].imports) {
      if (!edge.external && edge.kind !== "dynamic-import") reached.add(edge.path);
    }
  }
  return reached;
}

/**
 * The build rewrites bare specifiers to paths inside node_modules; recover the package name.
 * Anything else (node builtins, a bare specifier the rewrite missed) is returned as is.
 */
function packageName(external) {
  if (!external.includes("node_modules/")) return external;
  const [scope, name] = external.split("node_modules/").at(-1).split("/");
  return scope.startsWith("@") ? `${scope}/${name}` : scope;
}
