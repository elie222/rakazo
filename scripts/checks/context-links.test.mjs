import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

test("agent instructions and context maps link to existing repository paths", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const files = ["AGENTS.md", ...globSync("docs/context/*.md", { cwd: root })];
  const broken = [];
  for (const file of files) {
    const source = path.join(root, file);
    const markdown = readFileSync(source, "utf8");
    for (const [, target] of markdown.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      if (!existsSync(path.resolve(path.dirname(source), target))) {
        broken.push(`${file} links to ${target}`);
      }
    }
  }
  assert.equal(broken.length, 0, `Update or remove stale links:\n${broken.join("\n")}`);
});
