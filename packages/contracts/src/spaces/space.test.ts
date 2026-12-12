import { describe, expect, it } from "vitest";
import type { SpaceBot } from "./space.js";
import { toSpaceBot } from "./space.js";

describe("toSpaceBot", () => {
  it("keeps every field another Space lists, including who wrote the preview, and nothing else", () => {
    const bot: SpaceBot = {
      id: "bot-1",
      spaceId: "space-2",
      threadId: "thread-1",
      name: "Planner",
      title: "",
      color: "#FF9F0A",
      notifyOnFinish: true,
      pinned: false,
      sectionId: null,
      unread: true,
      snoozedUntil: null,
      parentBotId: null,
      preview: "Booked",
      previewFromBot: true,
      status: "idle",
      threadStatus: "idle",
      runErrorId: null,
      updatedAt: "2026-01-10T11:00:00.000Z",
      conversationMode: "shared",
    };
    // A row read from the database carries more than other Spaces may see.
    const row = { ...bot, instructions: "private" };
    const listed = toSpaceBot(row);
    expect(listed).toEqual(bot);
  });
});
