import { CIPHERTEXT_PREFIX } from "@autobots/db";
import { expect, it } from "vitest";
import { routineItemsPrompt } from "./routine-items.prompt.js";
import { routineItemNotes } from "./routine-items.tool-definition.js";

it("omits the routine item context when there are no saved decisions", () => {
  expect(routineItemsPrompt([])).toBeUndefined();
});

it("rejects an item key reserved for encrypted database values", () => {
  expect(
    routineItemNotes.safeParse([
      { key: `${CIPHERTEXT_PREFIX}fixture:payload`, decision: "skipped" },
    ]).success,
  ).toBe(false);
});
