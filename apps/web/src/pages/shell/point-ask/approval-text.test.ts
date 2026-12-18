import { expect, it } from "vitest";
import { approvalText } from "./approval-text";

it("isolates RTL names and distinguishes hidden characters from literal escapes", () => {
  expect(approvalText("שלום\u2069\u202e\n”")).toBe(
    "\u2068שלום\\u{2069}\\u{202e}\\u{a}\\u{201d}\u2069",
  );
  expect(approvalText("\\u{a}")).not.toBe(approvalText("\n"));
});
