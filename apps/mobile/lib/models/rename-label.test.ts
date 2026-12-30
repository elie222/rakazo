import { MAX_MODEL_CONNECTION_LABEL } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { renameLabel } from "./rename-label";

it("keeps only complete characters when trimming a provider rename to fit", () => {
  const prefix = "x".repeat(MAX_MODEL_CONNECTION_LABEL - 1);
  expect(renameLabel(` ${prefix}😀 `)).toBe(prefix);
  expect(renameLabel(`${prefix.slice(1)}😀`)).toBe(`${prefix.slice(1)}😀`);
});
