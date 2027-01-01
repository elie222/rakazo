import { describe, expect, it, vi } from "vitest";
import {
  commitSpaceRename,
  countUnreadChats,
  emptySpacePath,
  sidebarGroupsForSpaces,
  unifiedSidebarGroups,
} from "./space-sidebar";

function chat(id: string, name: string) {
  return {
    id,
    name,
    title: "",
    preview: "",
    pinned: false,
    sectionId: null,
    parentBotId: null,
  };
}

function space(
  id: string,
  name: string,
  options: { canRename?: boolean; canDelete?: boolean; bots?: ReturnType<typeof chat>[] } = {},
) {
  return {
    id,
    name,
    canRename: options.canRename ?? false,
    canDelete: options.canDelete ?? false,
    bots: options.bots ?? [chat(`${id}-bot`, "Chief")],
    groups: [],
    botSections: [],
  };
}

describe("sidebarGroupsForSpaces", () => {
  it("marks a Space with guests on its header, even when it is the only one", () => {
    const [header] = sidebarGroupsForSpaces(
      [{ ...space("space-1", "Clients"), hasGuests: true }],
      "",
    );
    expect(header).toMatchObject({ title: "Clients", hasGuests: true, showLock: false });
    const [plain] = sidebarGroupsForSpaces([space("space-1", "Personal")], "");
    expect(plain).toMatchObject({ hasGuests: false });
    // A lone Space shown as its sections marks only the first of them.
    const sectioned = {
      ...space("space-1", "Clients"),
      hasGuests: true,
      bots: [{ ...chat("a", "Alpha"), sectionId: "s1" }],
      botSections: [{ id: "s1", name: "Projects" }],
    };
    expect(
      sidebarGroupsForSpaces([sectioned], "").map((group) => [group.title, group.hasGuests]),
    ).toEqual([
      ["Projects", true],
      ["Unassigned", false],
    ]);
  });

  it("keeps an empty space with saved sections openable", () => {
    const empty = {
      ...space("space-2", "Support", { canRename: true, bots: [] }),
      botSections: [{ id: "saved", name: "Archived projects" }],
    };
    const groups = sidebarGroupsForSpaces([space("space-1", "Personal"), empty], "");
    expect(groups.filter((group) => group.spaceId === empty.id)).toEqual([
      expect.objectContaining({ emptySpaceId: "space-2", title: "Support" }),
      expect.objectContaining({
        sectionId: "saved",
        title: "Support",
        subtitle: "Archived projects",
        bots: [],
        emptySpaceId: undefined,
      }),
    ]);
  });

  it("keeps an empty section deletable when the only space has no chats", () => {
    const input = {
      ...space("space-1", "Personal", { bots: [] }),
      botSections: [{ id: "old", name: "Old ideas" }],
    };
    expect(sidebarGroupsForSpaces([input], "")).toEqual([
      expect.objectContaining({ key: "section:old", sectionId: "old", title: "Old ideas" }),
    ]);
    expect(sidebarGroupsForSpaces([input], "Old")).toEqual([]);
  });

  it("retains empty section and Unassigned drop targets when not searching", () => {
    const input = {
      ...space("space-1", "Personal"),
      bots: [{ ...chat("a", "Alpha"), sectionId: "s1" }],
      botSections: [
        { id: "s1", name: "Projects" },
        { id: "s2", name: "Empty" },
      ],
    };
    expect(sidebarGroupsForSpaces([input], "").map((group) => group.key)).toEqual([
      "section:s1",
      "section:s2",
      "unassigned",
    ]);
    expect(sidebarGroupsForSpaces([input], "Alpha").map((group) => group.key)).toEqual([
      "section:s1",
    ]);
  });

  it("shows pinned chats as untitled tiles and names the list after them by its Space", () => {
    const input = space("space-1", "Personal", {
      canRename: true,
      bots: [{ ...chat("pin", "Pinned bot"), pinned: true }, chat("loose", "Loose bot")],
    });
    expect(
      sidebarGroupsForSpaces([input], "", { pinned: "Pinned", unassigned: "Unassigned" }).map(
        (group) => [group.title, group.tiles, group.canOpenSpaceSettings],
      ),
    ).toEqual([
      [null, true, false],
      ["Personal", false, true],
    ]);
  });

  it("puts every Space's pinned tiles untitled at the top when several Spaces are listed", () => {
    const personal = space("space-1", "Personal", {
      bots: [{ ...chat("pin", "Pinned bot"), pinned: true }, chat("loose", "Loose bot")],
    });
    const team = space("space-2", "Team", {
      bots: [{ ...chat("team-pin", "Team pin"), pinned: true }, chat("team-loose", "Team bot")],
    });
    expect(
      sidebarGroupsForSpaces([personal, team], "").map((group) => [
        group.key,
        group.title,
        group.canOpenSpaceSettings,
      ]),
    ).toEqual([
      ["space:space-1:pinned", null, false],
      ["space:space-2:pinned", null, false],
      ["space:space-1:unassigned", "Personal", true],
      ["space:space-2:unassigned", "Team", true],
    ]);
  });

  it("keeps the Space name above the tiles when every chat is pinned", () => {
    const input = {
      ...space("space-1", "Personal", { bots: [{ ...chat("pin", "Pinned bot"), pinned: true }] }),
      hasGuests: true,
    };
    expect(sidebarGroupsForSpaces([input], "")).toEqual([
      expect.objectContaining({
        title: "Personal",
        tiles: true,
        hasGuests: true,
        canOpenSpaceSettings: true,
      }),
    ]);
  });

  it("names the only space on the header that holds its settings", () => {
    const [group] = sidebarGroupsForSpaces([space("space-1", "Personal", { canRename: true })], "");

    expect(group).toMatchObject({
      title: "Personal",
      spaceName: "Personal",
      canOpenSpaceSettings: true,
      showLock: false,
    });
    expect(group?.bots).toHaveLength(1);
  });

  it("still names each space once there is more than one", () => {
    const groups = sidebarGroupsForSpaces(
      [
        space("space-1", "Personal", { canRename: true }),
        space("space-2", "Support", { canRename: true, canDelete: true, bots: [] }),
      ],
      "",
    );

    expect(groups.map((group) => group.title)).toEqual(["Personal", "Support"]);
    expect(groups[0]).toMatchObject({ canOpenSpaceSettings: true });
    expect(groups[1]).toMatchObject({
      canOpenSpaceSettings: true,
      emptySpaceId: "space-2",
    });
  });

  it("keeps settings reachable for a member who cannot rename or delete", () => {
    const groups = sidebarGroupsForSpaces(
      [space("space-1", "Personal", { canRename: true }), space("space-2", "Shared")],
      "",
    );

    expect(groups[1]).toMatchObject({
      title: "Shared",
      canOpenSpaceSettings: true,
    });
  });

  it("keeps settings reachable in a member's only empty space", () => {
    expect(sidebarGroupsForSpaces([space("space-1", "Shared", { bots: [] })], "")).toEqual([
      expect.objectContaining({
        title: "Shared",
        spaceName: "Shared",
        canOpenSpaceSettings: true,
      }),
    ]);
  });

  it("hides space actions while a search removes every chat from the only space", () => {
    expect(
      sidebarGroupsForSpaces([space("space-1", "Personal", { canRename: true })], "missing"),
    ).toEqual([]);
  });
});

it.each([
  { who: "someone who added one", path: "/app" },
  {
    who: "someone who deleted their bots",
    space: { isDefault: true, hasContent: true },
    path: "/app",
  },
  { who: "someone still due a first bot", space: { isDefault: true }, path: "/onboarding" },
  { who: "someone without a model", me: { needsModel: true }, path: "/onboarding" },
  {
    who: "someone with starter credits to claim",
    me: { starterCredits: true },
    path: "/onboarding",
  },
  { who: "someone whose account did not load", me: null, path: "/onboarding" },
])("opens an empty Space at $path for $who", ({ path, space, me = {} }) => {
  expect(
    emptySpacePath(
      { isDefault: false, hasContent: false, ...space },
      me && { needsModel: false, ...me },
    ),
  ).toBe(path);
});

describe("commitSpaceRename", () => {
  it("applies the saved name when the following refresh fails", async () => {
    const rename = vi.fn(async () => undefined);
    const apply = vi.fn();
    const refresh = vi.fn(async () => {
      throw new Error("list failed");
    });

    await expect(commitSpaceRename({ rename, apply, refresh })).resolves.toBeUndefined();
    expect(rename).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("does not apply a name when the rename itself fails", async () => {
    const apply = vi.fn();
    const refresh = vi.fn(async () => undefined);

    await expect(
      commitSpaceRename({
        rename: async () => {
          throw new Error("Space deletion is already in progress");
        },
        apply,
        refresh,
      }),
    ).rejects.toThrow("Space deletion is already in progress");
    expect(apply).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

it("counts unread bots and groups from the sidebar across spaces", () => {
  const input = [
    {
      ...space("first", "First"),
      bots: [
        { ...chat("read", "Read"), unread: false },
        { ...chat("bot", "Unread bot"), unread: true, pinned: true },
      ],
      groups: [{ ...chat("group", "Unread group"), unread: true }],
    },
    {
      ...space("second", "Second"),
      bots: [{ ...chat("other", "Other"), unread: true }],
      groups: [],
    },
  ];
  expect(countUnreadChats(sidebarGroupsForSpaces(input, ""))).toBe(3);
  expect(countUnreadChats(sidebarGroupsForSpaces(input, "Unread"))).toBe(2);
  expect(countUnreadChats(sidebarGroupsForSpaces(input, "Read group"))).toBe(1);
  expect(countUnreadChats(sidebarGroupsForSpaces(input, "missing"))).toBe(0);
  input[0]!.groups[0]!.unread = false;
  expect(countUnreadChats(sidebarGroupsForSpaces(input, ""))).toBe(2);
  input[0]!.bots[0]!.unread = true;
  expect(countUnreadChats(sidebarGroupsForSpaces(input, ""))).toBe(3);
  expect(countUnreadChats([])).toBe(0);
});

describe("snoozed chats", () => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const snoozed = { ...chat("later", "Later"), snoozedUntil: "2026-11-08T09:00:00.000Z" };
  const woken = { ...chat("woken", "Woken"), snoozedUntil: "2026-11-07T09:00:00.000Z" };
  const roster = (query: string) =>
    sidebarGroupsForSpaces(
      [space("s", "Home", { bots: [snoozed, woken, chat("plain", "Plain")] })],
      query,
      undefined,
      now,
    ).flatMap((section) => section.bots.map((item) => ({ id: item.id, woke: item.woke })));

  it("leaves snoozed chats out of the list and marks woken ones", () => {
    expect(roster("")).toEqual([
      { id: "woken", woke: true },
      { id: "plain", woke: false },
    ]);
  });

  it("still finds a snoozed chat by search", () => {
    expect(roster("later")).toEqual([{ id: "later", woke: false }]);
  });
});

it("combines pins, orders other chats by activity and preserves guest warnings", () => {
  const spaces = ["a", "b", "c"].map((id, index) => ({
    ...space(id, id),
    hasGuests: id === "c",
    bots: [false, true].map((pinned) => ({
      ...chat(pinned ? `${id}-pin` : id, id),
      pinned,
      updatedAt: `2026-01-0${index + 1}T00:00:00Z`,
    })),
    groups: [],
  }));
  spaces[0]!.bots.push({ ...spaces[0]!.bots[0]!, id: "latest", updatedAt: "2026-01-04T00:00:00Z" });
  spaces.push({ ...spaces[0]!, id: "empty", bots: [] });
  spaces.push({ ...spaces[2]!, id: "only-pins", bots: [{ ...spaces[2]!.bots[1]!, id: "solo" }] });
  const sections = unifiedSidebarGroups(sidebarGroupsForSpaces(spaces, ""), spaces);
  expect(sections.some((section) => section.emptySpaceId === "empty")).toBe(true);
  expect(sections[0]?.bots.map((item) => item.id)).toEqual(["a-pin", "b-pin", "c-pin"]);
  expect(sections[1]).toMatchObject({ tiles: true, hasGuests: true, spaceId: "only-pins" });
  expect(sections[2]?.bots.map((item) => item.id)).toEqual(["latest", "b", "a"]);
  expect(sections.some((section) => section.spaceId === "c" && section.hasGuests)).toBe(true);
});
