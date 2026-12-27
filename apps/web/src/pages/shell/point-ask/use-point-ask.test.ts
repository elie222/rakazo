import { expect, it } from "vitest";
import { pointDefaultBot } from "./use-point-ask";

const bot = (id: string, conversationMode: "private" | "shared", updatedAt: string) => ({
  id,
  conversationMode,
  updatedAt,
});

it("only defaults to another bot when there is no open bot", () => {
  const bots = [
    bot("team", "shared", "2026-12-12T10:00:00Z"),
    bot("old", "private", "2026-12-01T10:00:00Z"),
    bot("mine", "private", "2026-12-11T10:00:00Z"),
  ];
  expect(pointDefaultBot(bots, "old")).toBe("old");
  expect(pointDefaultBot(bots, "team")).toBeNull();
  expect(pointDefaultBot(bots, "missing", true)).toBeNull();
  expect(pointDefaultBot(bots, "team", true)).toBe("team");
  expect(pointDefaultBot(bots, undefined)).toBe("mine");
  expect(pointDefaultBot([bots[0]!], "team")).toBeNull();
  expect(pointDefaultBot([bots[0]!], undefined)).toBeNull();
});
