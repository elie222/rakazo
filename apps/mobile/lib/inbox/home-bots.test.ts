import { expect, it } from "vitest";
import type { MobileSpaceNavigation } from "../api/mobile-types";
import { homeBots } from "./home-bots";

it("shows pins across spaces first, skipping snoozed bots and the duplicate current space", () => {
  const bot = {
    id: "recent",
    name: "Planner",
    color: "#afcbde",
    status: "idle",
    updatedAt: "2026-01-02",
    pinned: false,
    unread: false,
    preview: "**Plan** ready",
  };
  const current = {
    id: "work",
    bots: [bot, { ...bot, id: "quiet", pinned: true, snoozedUntil: "2026-01-05T00:00:00Z" }],
  };
  const spaces = [
    current,
    {
      id: "personal",
      bots: [
        { ...bot, id: "unread", unread: true, updatedAt: "2026-01-01" },
        { ...bot, id: "pin", pinned: true, status: "waiting_input" },
      ],
    },
  ];
  const result = homeBots({ current, spaces } as MobileSpaceNavigation, Date.parse("2026-01-03"));
  expect(result.map((bot) => bot.id)).toEqual(["pin", "unread", "recent"]);
  expect(result[0]).toMatchObject({ spaceId: "personal", waiting: true, preview: "Plan ready" });
});
