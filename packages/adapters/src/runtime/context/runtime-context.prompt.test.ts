import { expect, it } from "vitest";
import { navigationSnapshotsPrompt } from "./runtime-context.prompt.js";

it("keeps both ends of shortened history valid across a UTF-8 round trip", () => {
  const content = `${"a".repeat(279)}🌍 middle 🌍${"b".repeat(119)}`;
  const prompt = navigationSnapshotsPrompt([{ id: "m", role: "user", content }]);
  expect(Buffer.from(prompt).toString()).toBe(prompt);
});
