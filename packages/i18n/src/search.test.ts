import { expect, it } from "vitest";
import { searchKindLabel } from "./search.js";

const message = {
  kind: "message" as const,
  botId: "bot-a",
  botName: "Scout",
  title: "Found note",
  snippet: "A **matching** line",
  messageId: "message-a",
};

it("labels a group conversation as a group", () => {
  expect(searchKindLabel({ ...message, kind: "conversation", groupId: "group-a" })).toBe("Group");
});
