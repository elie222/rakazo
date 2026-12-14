import { expect, it } from "vitest";
import { pointDefaultBot } from "./use-point-ask";

const bot = (id: string, conversationMode: "private" | "shared", updatedAt: string) => ({
  id,
  conversationMode,
  updatedAt,
});

it("defaults to the open bot when private, else the latest private bot", () => {
  const bots = [
    bot("team", "shared", "2026-12-12T10:00:00Z"),
    bot("old", "private", "2026-12-01T10:00:00Z"),
    bot("mine", "private", "2026-12-11T10:00:00Z"),
  ];
  expect(pointDefaultBot(bots, "old")).toBe("old");
  expect(pointDefaultBot(bots, "team")).toBe("mine");
  expect(pointDefaultBot([bots[0]!], "team")).toBe("team");
  expect(pointDefaultBot([bots[0]!], undefined)).toBeNull();
});
