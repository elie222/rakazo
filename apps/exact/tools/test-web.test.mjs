import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { webTestSource } from "./test-web.mjs";

const directory = fileURLToPath(new URL("../tests/", import.meta.url));

test("browser shortcut fixtures preserve all cases and assertions", () => {
  const cases = readdirSync(directory).filter((name) => name.endsWith(".test.contract"));
  assert.ok(cases.length > 0);
  let translated = 0;
  for (const name of cases) {
    const original = readFileSync(path.join(directory, name), "utf8");
    assert.equal(webTestSource(original, "darwin"), original);
    const linux = webTestSource(original, "linux");
    assert.equal(webTestSource(original, "win32"), linux);
    const before = original.split("\n");
    const after = linux.split("\n");
    assert.equal(after.length, before.length);
    for (const [index, line] of before.entries()) {
      if (line !== after[index]) {
        assert.match(line, /^\s*type "[^"]+" key "Meta\+/);
        assert.equal(after[index], line.replace('key "Meta+', 'key "Control+'));
        translated++;
      }
    }
  }
  assert.ok(translated >= 30);
});

test("only application Mod shortcuts become Control in a non-Mac browser", () => {
  const before = [
    '  type "home" key "Meta+k"',
    '  type "composer" key "Meta+Shift+M"',
    '  type "composer" key "Meta+D"',
    '  type "home" key "Meta+Shift+l"',
    '  type "home" key "Meta+["',
    '  type "home" key "Meta+]"',
    '  type "composer" key "Meta+F"',
    '  type "home" key "Meta+l"',
    '  type "composer" "key \\"Meta+k\\""',
    '  expect text "shortcut" == "Meta+k"',
  ];
  const after = before.map((line, index) =>
    index < 4 ? line.replace('key "Meta+', 'key "Control+') : line,
  );
  assert.equal(webTestSource(before.join("\n"), "linux"), after.join("\n"));
});
