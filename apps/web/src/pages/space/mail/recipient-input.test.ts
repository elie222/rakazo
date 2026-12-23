import { expect, it } from "vitest";
import { parseRecipientInput } from "./recipient-input";

it("keeps escaped quotes and commas inside a pasted display name", () => {
  expect(
    parseRecipientInput(String.raw`"Team \"East, West\"" <team@example.com>, next@example.com`),
  ).toEqual(["team@example.com", "next@example.com"]);
});
