import { expect, it } from "vitest";
import { cutReplyAtLimitPrompt } from "./continuation.prompt.js";

it("keeps the continuation quote well formed when its boundary crosses an emoji", () => {
  const tail = "a".repeat(79);
  const prompt = cutReplyAtLimitPrompt(`🌿${tail}`);
  expect(prompt).toContain(`"${tail}"`);
});
