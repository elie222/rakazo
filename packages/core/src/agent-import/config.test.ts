import { expect, it } from "vitest";
import { normalizeImportProvider } from "./config.js";

it("keeps unknown provider names that coincide with inherited properties", () => {
  expect(normalizeImportProvider(" Constructor ")).toBe("constructor");
  expect(normalizeImportProvider("__proto__")).toBe("__proto__");
});
