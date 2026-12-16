import type { SpaceNavigation } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { homeBots } from "./home-bots.js";

it("ranks pins across spaces while retaining snoozed choices without message text", () => {
  const bot = {
    id: "recent",
    name: "Planner",
    color: "#afcbde",
    status: "idle",
    updatedAt: "2026-01-02",
    pinned: false,
    unread: false,
    preview: `${"x".repeat(119)}😀`,
  };
  const current = {
    id: "work",
    bots: [bot, { ...bot, id: "quiet", pinned: true, snoozedUntil: "2026-01-05T00:00:00Z" }],
  };
  const spaces = [
    { ...current, paused: false },
    {
      id: "personal",
      paused: false,
      name: "Personal",
      bots: [
        {
          ...bot,
          id: "unread",
          color: "#abc",
          status: "waiting_input",
          threadStatus: "idle",
          unread: true,
          updatedAt: "2026-01-01",
        },
        { ...bot, id: "pin", pinned: true, status: "waiting_input" },
      ],
    },
  ];
  const result = homeBots({ current, spaces } as SpaceNavigation);
  expect(result.map((bot) => bot.id)).toEqual(["quiet", "pin", "unread", "recent"]);
  expect(result.find((bot) => bot.id === "quiet")).toMatchObject({
    snoozedUntilMs: Date.parse("2026-01-05T00:00:00Z"),
  });
  expect(result.find((bot) => bot.id === "pin")).toMatchObject({
    spaceId: "personal",
    spaceName: "Personal",
    waiting: true,
  });
  expect(result.find((bot) => bot.id === "unread")).toMatchObject({
    waiting: false,
    color: "#aabbcc",
  });
  expect(JSON.stringify(result)).not.toContain("preview");
  const legacy = spaces.map((space) => ({ ...space, paused: undefined }));
  expect(homeBots({ current, spaces: legacy } as SpaceNavigation)).toEqual([]);
  const paused = spaces.map((space) => ({ ...space, paused: true }));
  expect(homeBots({ current, spaces: paused } as SpaceNavigation)).toEqual([]);
});

it("keeps an explicitly selectable chat beyond the first 200 recommendations", () => {
  const bots = Array.from({ length: 201 }, (_, index) => ({
    id: String(index),
    name: "Helper",
    color: "#afcbde",
    updatedAt: "2026-01-02",
    pinned: false,
    unread: index < 200,
    status: "idle",
  }));
  const current = { id: "work", bots };
  const navigation = { current, spaces: [{ ...current, paused: false }] } as SpaceNavigation;
  expect(homeBots(navigation).at(-1)?.id).toBe("200");
});

it("forwards photo and SVG avatars for widgets without leaking file URLs", () => {
  const photo = "data:image/png;base64,iVBORw0KGgo=";
  const fileUrl = `/api/v1/bot-avatars/work/file-bot/${"a".repeat(32)}`;
  const current = {
    id: "work",
    bots: [
      {
        id: "photo-bot",
        name: "Chief",
        color: photo,
        status: "idle",
        updatedAt: "2026-01-03",
        pinned: false,
        unread: false,
      },
      {
        id: "bird-bot",
        name: "Email",
        color: "#1CC3B0",
        avatarSet: "birds",
        status: "idle",
        updatedAt: "2026-01-02",
        pinned: false,
        unread: false,
      },
      {
        id: "file-bot",
        name: "Coder",
        color: fileUrl,
        status: "idle",
        updatedAt: "2026-01-01",
        pinned: false,
        unread: false,
      },
    ],
  };
  const navigation = { current, spaces: [{ ...current, paused: false }] } as SpaceNavigation;
  const result = homeBots(navigation);
  expect(result.find((bot) => bot.id === "photo-bot")).toMatchObject({
    avatar: photo,
    color: undefined,
  });
  expect(result.find((bot) => bot.id === "bird-bot")?.avatar).toMatch(/^data:image\/svg\+xml,/);
  expect(result.find((bot) => bot.id === "file-bot")).toMatchObject({
    avatar: undefined,
    color: undefined,
  });
});
