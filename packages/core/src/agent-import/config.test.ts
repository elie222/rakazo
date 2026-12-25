import { expect, it } from "vitest";
import {
  hasAgentImportSecrets,
  normalizeImportProvider,
  prepareAgentImportFiles,
} from "./config.js";

it("keeps unknown provider names that coincide with inherited properties", () => {
  expect(normalizeImportProvider(" Constructor ")).toBe("constructor");
  expect(normalizeImportProvider("__proto__")).toBe("__proto__");
});

it("ignores inherited Object.prototype property names in env vars", () => {
  const openclaw = JSON.stringify({
    env: { vars: { toString: "not-a-secret", valueOf: "also-not-a-secret" } },
  });
  expect(hasAgentImportSecrets("openclaw.json", openclaw)).toBe(false);

  const prepared = prepareAgentImportFiles(
    new Map([
      ["openclaw.json", openclaw],
      [".env", "toString=not-a-secret\nvalueOf=also-not-a-secret\nconstructor=nope\n"],
    ]),
    { includeSecrets: true },
  );
  expect(JSON.parse(prepared.get("openclaw.json")!).env).toBeUndefined();
  expect(prepared.get(".env")).toBe("");
});
