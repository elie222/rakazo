import { expect, it } from "vitest";
import { nativeTextPrompt } from "./runtime.prompt.js";

it("redacts a protected value before retaining the last 4000 characters", () => {
  const synthetic = "fixture-private-value-9e5cc";
  const tail = "a".repeat(3975);
  const prefix = "old context ".repeat(4);
  const message = [{ role: "assistant", content: `${prefix}${synthetic}${tail}` }];
  const { conversation } = JSON.parse(nativeTextPrompt("New question", message, [synthetic]));
  expect(conversation[0].text).toContain("[redacted]");
  expect(conversation[0].text).not.toContain(synthetic.slice(2));
  expect(conversation[0].text).toHaveLength(4000);
});
