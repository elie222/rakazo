import { expect, it, vi } from "vitest";
import { quickReactions, recentReactions, rememberReaction } from "./quick-reactions";

it("fills four shortcuts with distinct supported reactions, most recent first", () => {
  expect(quickReactions([])).toEqual(["👍", "❤️", "😂", "🎉"]);
  expect(quickReactions(["😮", "unknown", "😮", "❤️"])).toEqual(["😮", "❤️", "👍", "😂"]);
  expect(quickReactions(["👎", "🎉", "❤️", "😮", "👍"])).toEqual(["👎", "🎉", "❤️", "😮"]);
});

it("moves a repeated choice to the front and keeps the order across launches", async () => {
  await rememberReaction("👎");
  await rememberReaction("😮");
  await rememberReaction("👎");
  expect(recentReactions.get()).toEqual(["👎", "😮", "👍", "❤️"]);
  vi.resetModules();
  const reloaded = await import("./quick-reactions");
  expect(await reloaded.recentReactions.load()).toEqual(["👎", "😮", "👍", "❤️"]);
});
