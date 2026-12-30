import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openMuseLedger } from "./ledger.mjs";

const request = {
  binding: "fixture-destination",
  operationId: "fixture-operation",
  text: "Fixture exact text with\na line break.",
};

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "rakazo-muse-ledger-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test("a reconnect recognizes a completed delivery and verifies the exact text", (t) => {
  const dir = tempDir(t);
  const first = openMuseLedger(dir);
  try {
    const operation = first.reserve(request);
    operation.markSent("fixture-pending-id");
    operation.complete();
  } finally {
    first.close();
  }

  const second = openMuseLedger(dir);
  try {
    assert.equal(second.reserve(request).status, "completed");
    assert.equal(second.reserve({ ...request, text: `${request.text} ` }).status, "conflict");
    assert.equal(second.reserve({ ...request, binding: "other-destination" }).status, "reserved");
  } finally {
    second.close();
  }

  for (const file of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, file));
    for (const value of [...Object.values(request), "fixture-pending-id"]) {
      assert.equal(bytes.includes(Buffer.from(value)), false);
    }
  }
});

test("an abruptly exited process leaves a reservation before and after dispatch", (t) => {
  for (const sent of [false, true]) {
    const dir = tempDir(t);
    const script = `
      import { openMuseLedger } from ${JSON.stringify(new URL("./ledger.mjs", import.meta.url).href)};
      const ledger = openMuseLedger(process.argv[1]);
      const operation = ledger.reserve(${JSON.stringify(request)});
      if (${sent}) operation.markSent("fixture-pending-id");
      process.exit(0);
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", script, dir], { stdio: "pipe" });
    const ledger = openMuseLedger(dir);
    try {
      assert.equal(ledger.reserve(request).status, sent ? "dispatched" : "uncertain");
    } finally {
      ledger.close();
    }
  }
});

test("another database handle sees a committed reservation before it can dispatch", (t) => {
  const dir = tempDir(t);
  const first = openMuseLedger(dir);
  const second = openMuseLedger(dir);
  try {
    const operation = first.reserve(request);
    assert.equal(second.reserve(request).status, "uncertain");
    operation.markSent("fixture-pending-id");
    assert.equal(operation.releaseUnsent(), false);
    assert.equal(second.reserve(request).status, "dispatched");
    operation.complete();
    assert.equal(second.reserve(request).status, "completed");
  } finally {
    first.close();
    second.close();
  }
});
