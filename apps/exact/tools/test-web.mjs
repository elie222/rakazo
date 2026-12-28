// Exact resolves Mod to Control in a Linux/Windows browser, but its test driver
// accepts only physical modifiers. Generate browser-specific copies of the
// authored tests without changing their cases, fixtures or assertions.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("..", import.meta.url));
const primary = new Set([
  "k",
  "shift+arrowdown",
  "shift+arrowup",
  "i",
  "b",
  "shift+f",
  "/",
  "n",
  "shift+,",
  "shift+<",
  "shift+m",
  "shift+e",
  "d",
  "shift+l",
]);

export function webTestSource(source, platform = process.platform) {
  if (platform === "darwin") return source;
  // Explicit Meta history and find shortcuts remain Meta; only app-defined Mod chords
  // are adapted. Nothing in a fixture payload or assertion is rewritten.
  return source.replace(
    /^(\s*type "[^"\n]+" key ")Meta\+([^"\n]+)(".*)$/gm,
    (line, start, chord, end) =>
      primary.has(chord.toLowerCase()) ? `${start}Control+${chord}${end}` : line,
  );
}

function main() {
  // A sibling to tests/ preserves ../assets and ../fixtures references.
  const dir = mkdtempSync(path.join(app, ".web-tests-"));
  try {
    const authored = readdirSync(path.join(app, "tests"))
      .filter((name) => name.endsWith(".test.contract"))
      .sort();
    if (!authored.length) throw new Error("No authored Exact tests");
    const rootTests = readdirSync(app)
      .filter((name) => name.endsWith(".test.contract"))
      .sort();
    if (rootTests.length) throw new Error("Include root Exact tests before running this suite");
    const files = authored.map((name) => {
      const target = path.join(dir, name);
      writeFileSync(target, webTestSource(readFileSync(path.join(app, "tests", name), "utf8")));
      return target;
    });
    console.log(`Running all ${files.length} authored Exact web test files on ${process.platform}`);
    const result = spawnSync("bun", ["exact.mjs", "test", "web", ...files], {
      cwd: app,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
