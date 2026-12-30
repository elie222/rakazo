import { expect, it } from "vitest";
import { afterReplySent } from "./reply";

it("clears only the submitted reply, preserving edits and identical drafts in another thread", () => {
  const sent = { text: "Hello" };
  expect(afterReplySent(sent, sent).text).toBe("");
  for (const draft of [{ text: "Hello again" }, { text: "Hello" }]) {
    expect(afterReplySent(draft, sent)).toBe(draft);
  }
});
