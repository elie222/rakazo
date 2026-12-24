import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scanClients } from "./scan-clients.mjs";

function compare(t, mobile, web) {
  const root = mkdtempSync(join(tmpdir(), "client-copies-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "mobile.ts"), mobile);
  writeFileSync(join(root, "web.ts"), web);
  return scanClients([root]).duplicates;
}

test("different RPC clients still expose the same approval logic", (t) => {
  const save = (call) => `async function save(selection, rules, target) {
    const request = buildRequest(selection, rules, target);
    if (!request) return;
    if (request.kind === "remove") {
      await ${call};
    }
    const next = rules.filter(rule => rule.id !== request.id);
    if (request.kind === "set") next.push(request.rule);
    return next.sort((a, b) => a.name.localeCompare(b.name));
  }`;
  const matches = compare(
    t,
    save('rpc("approvalRules/remove", request.input)'),
    save("client.approvalRules.remove(request.input)"),
  );
  assert.ok(matches.some((match) => match.kind === "similar"));
});

test("a dependency array does not match unrelated destructured props", (t) => {
  const names = (prefix) => Array.from({ length: 45 }, (_, i) => prefix + i).join(",\n");
  const matches = compare(
    t,
    `useMemo(build, [\n${names("dep")}\n]);`,
    `function Card({\n${names("prop")}\n}) {}`,
  );
  assert.equal(matches.length, 0);
});
