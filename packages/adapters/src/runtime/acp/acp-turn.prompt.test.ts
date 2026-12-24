import { expect, it } from "vitest";
import { imageSource } from "./acp-turn.prompt.js";

it("keeps a replayed image source valid when a character spans the cut", () => {
  const source = imageSource(`${"a".repeat(79)}🌍 caption`);
  expect(Buffer.from(source).toString()).toBe(source);
});
