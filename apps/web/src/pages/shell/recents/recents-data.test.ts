import type { Bot, Group, Space, SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { recentsChats, recentsRoster } from "./recents-data";

const at = "2026-12-07T10:00:00.000Z";

function spaceBot(id: string, spaceId: string) {
  return { id, spaceId, updatedAt: at } as SpaceBot;
}

function spaceGroup(id: string, spaceId: string) {
  return { id, spaceId, updatedAt: at } as SpaceGroup;
}

it("lists the chats of every space once, taking the open space from the live roster", () => {
  const open = { id: "open", bots: [spaceBot("stale", "open")], groups: [] } as unknown as Space;
  const other = {
    id: "other",
    bots: [spaceBot("elsewhere", "other")],
    groups: [spaceGroup("team", "other")],
  } as unknown as Space;

  const roster = recentsRoster(
    [open, other],
    "open",
    [spaceBot("live", "open") as Bot],
    [] as Group[],
  );

  expect(recentsChats(roster.bots, roster.groups).map(({ chat }) => chat.id)).toEqual([
    "live",
    "elsewhere",
    "team",
  ]);
});
