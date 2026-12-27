import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rpc, selectedSpaceId } from "../api/api";
import { adoptDeletedSpaceFallback, selectSpace } from "../api/api-server";
import type { MobileBot } from "../api/mobile-types";
import { mobileLogoAvatarActivity } from "../bots/logo-avatar-activity";
import { activateUiLocale } from "../i18n/i18n";
import type { InboxSpace } from "./inbox-spaces";
import {
  buildInboxListData,
  canDeleteInboxSpace,
  deleteSpaceTitle,
  inboxHasNoChats,
  inboxNeedsCreateHint,
  inboxSignal,
  parkedInboxChats,
  removeInboxSpace,
  retryInboxSpaceFallback,
  selectInboxSpace,
  snoozedHeadingKey,
  spaceHeadingKey,
  spaceInboxItems,
} from "./inbox-spaces";
import { offscreenUnreads } from "./offscreen-unreads";

vi.mock("../api/api-server", () => ({
  adoptDeletedSpaceFallback: vi.fn(),
  selectSpace: vi.fn(),
}));
vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  captureApiRequestContext: async (spaceId: string) => ({
    headers: { "x-rakazo-space-id": spaceId },
  }),
  selectedSpaceId: vi.fn(),
}));

function space(overrides: Partial<InboxSpace> = {}): InboxSpace {
  return {
    id: "space-work",
    name: "Work",
    isDefault: false,
    hasContent: false,
    canDelete: true,
    bots: [],
    groups: [],
    botSections: [],
    ...overrides,
  };
}

const bot: MobileBot = {
  id: "bot-1",
  name: "Helper",
  preview: "",
  color: "gray",
  computerMode: "team",
  notifyOnFinish: true,
  threadId: "thread-1",
  pinned: false,
  status: "idle",
  sectionId: null,
  archivedAt: null,
  unread: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  autoSpeak: false,
  fleetManagement: false,
};

it("splits parked chats into pinned tiles and recent rows without duplicating or showing snoozed chats", () => {
  const group = {
    id: "group-1",
    name: "Crew",
    members: [],
    preview: "",
    pinned: true,
    sectionId: null,
    archivedAt: null,
    unread: false,
    updatedAt: "2026-01-02T00:00:00Z",
  };
  const inbox = space({
    bots: [
      bot,
      { ...bot, id: "new", updatedAt: "2026-01-03T00:00:00Z" },
      { ...bot, id: "pinned", pinned: true },
      { ...bot, id: "later", pinned: true, snoozedUntil: "2026-01-05T00:00:00Z" },
    ],
    groups: [group],
  });
  const beforeWake = parkedInboxChats(inbox, Date.parse("2026-01-04T00:00:00Z"));
  expect(beforeWake.pinned).toMatchObject([
    { kind: "bot", bot: { id: "pinned" } },
    { kind: "group", group: { id: "group-1" } },
  ]);
  expect(beforeWake.chats).toMatchObject([
    { type: "bot", bot: { id: "new" } },
    { type: "bot", bot: { id: bot.id } },
  ]);
  const afterWake = parkedInboxChats(inbox, Date.parse("2026-01-06T00:00:00Z"));
  expect(afterWake.pinned).toMatchObject([
    { kind: "bot", bot: { id: "pinned" } },
    { kind: "bot", bot: { id: "later" } },
    { kind: "group", group: { id: "group-1" } },
  ]);
  expect(afterWake.chats).toHaveLength(2);
});

describe("spaceInboxItems", () => {
  it("keeps origins for pins and guest chats and offers empty Spaces in the combined list", () => {
    const spaces = [
      space({ id: "first", hasContent: true, bots: [{ ...bot, pinned: true }] }),
      space({ id: "other", hasGuests: true, bots: [{ ...bot, id: "guest" }] }),
      space({ id: "empty" }),
    ];
    const labels = new Map([
      ["first", "Home"],
      ["other", "Work / Shared"],
      ["empty", "Work / New"],
    ]);
    expect(buildInboxListData({ spaces, labels }, new Set(), "first", 0, false)).toMatchObject([
      { type: "pinned", chats: [{ origin: "Home" }] },
      { type: "heading", space: { hasGuests: true } },
      { type: "bot", origin: "Work / Shared" },
      { type: "heading", title: "Work / New", space: { id: "empty" } },
    ]);
  });
  it("gives each Space heading its neighbours, except in the merged list", () => {
    const spaces = [
      space({ id: "one", hasGuests: true, bots: [bot] }),
      space({ id: "two", hasGuests: true, bots: [bot] }),
      space({ id: "three", hasGuests: true, bots: [bot] }),
    ];
    const labels = new Map(spaces.map((entry) => [entry.id, entry.name]));
    const neighbours = (items: ReturnType<typeof buildInboxListData>) =>
      items.flatMap((item) =>
        item.type === "heading" ? [[item.space?.id, item.spaceAboveId, item.spaceBelowId]] : [],
      );
    expect(
      neighbours(
        buildInboxListData(
          { spaces, labels: new Map() },
          new Set([spaceHeadingKey("two")]),
          undefined,
          0,
          false,
        ),
      ),
    ).toEqual([
      ["one", undefined, "two"],
      ["two", "one", "three"],
      ["three", "two", undefined],
    ]);
    expect(
      neighbours(buildInboxListData({ spaces, labels }, new Set(), undefined, 0, false)),
    ).toEqual([
      ["one", undefined, undefined],
      ["two", undefined, undefined],
      ["three", undefined, undefined],
    ]);
  });
  it("keeps guest pins above a folded Space while snoozed pins stay inside it", () => {
    const guest = space({
      id: "shared",
      hasGuests: true,
      bots: [
        { ...bot, pinned: true },
        { ...bot, id: "later", pinned: true, snoozedUntil: "2026-01-04T00:00:00Z" },
      ],
    });
    const inbox = { spaces: [guest], labels: new Map([[guest.id, "Work / Shared"]]) };
    expect(
      buildInboxListData(inbox, new Set([spaceHeadingKey(guest.id)]), undefined, 0, false),
    ).toMatchObject([
      { type: "pinned", chats: [{ origin: "Work / Shared", bot: { id: bot.id } }] },
      { type: "heading", collapsed: true, count: 1, space: { hasGuests: true } },
    ]);
  });

  it("interleaves chats across organizations by activity while keeping snoozed chats folded", () => {
    const now = Date.parse("2026-01-03T00:00:00Z");
    const spaces = [
      space({
        id: "one",
        bots: [bot, { ...bot, id: "later", snoozedUntil: "2026-01-04T00:00:00Z" }],
      }),
      space({
        id: "two",
        groups: [{ ...bot, id: "group", members: [], updatedAt: "2026-01-02T00:00:00Z" }],
      }),
    ];
    const labels = new Map([
      ["one", "Home"],
      ["two", "Work"],
    ]);
    expect(buildInboxListData({ spaces, labels }, new Set(), undefined, now, false)).toMatchObject([
      { type: "group", origin: "Work", group: { id: "group" } },
      { type: "bot", origin: "Home", bot: { id: bot.id } },
      { type: "heading", collapsed: true, count: 1 },
    ]);
  });

  it("keeps the heading that marks guests on a lone default Space", () => {
    const lone = space({ isDefault: true, bots: [bot] });
    expect(spaceInboxItems([lone]).some((item) => item.type === "heading")).toBe(false);
    expect(spaceInboxItems([{ ...lone, hasGuests: true }])[0]).toMatchObject({
      type: "heading",
      title: "Work",
    });
  });

  it("updates built-in headings with the locale without translating custom names", () => {
    const input = space({
      isDefault: true,
      name: "Unassigned",
      bots: [
        { ...bot, pinned: true },
        { ...bot, id: "loose" },
      ],
      botSections: [
        {
          id: "custom",
          name: "Pinned",
          position: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    try {
      activateUiLocale("de");
      expect(
        spaceInboxItems([input])
          .filter((item) => item.type === "heading")
          .map((item) => [item.key, item.title]),
      ).toEqual([
        [`${input.id}:pinned`, "Angeheftet"],
        [`${input.id}:section:custom`, "Pinned"],
        [`${input.id}:unassigned`, "Nicht zugewiesen"],
      ]);
      activateUiLocale("en");
      expect(
        spaceInboxItems([input])
          .filter((item) => item.type === "heading")
          .map((item) => item.title),
      ).toEqual(["Pinned", "Pinned", "Unassigned"]);
    } finally {
      activateUiLocale("en");
    }
  });
  it("moves snoozed chats under a folded Snoozed heading until they wake", () => {
    const now = Date.parse("2026-11-07T12:00:00.000Z");
    const input = space({
      isDefault: true,
      bots: [
        { ...bot, id: "awake" },
        { ...bot, id: "asleep", pinned: true, snoozedUntil: "2026-11-08T09:00:00.000Z" },
        { ...bot, id: "woke", snoozedUntil: "2026-11-07T09:00:00.000Z" },
        // A bot waiting on an answer stays snoozed.
        {
          ...bot,
          id: "asking",
          status: "waiting_input",
          snoozedUntil: "2026-11-08T09:00:00.000Z",
        },
      ],
    });
    const key = snoozedHeadingKey(input.id);
    const ids = (items: ReturnType<typeof spaceInboxItems>) =>
      items.map((item) =>
        item.type === "bot" ? item.bot.id : item.type === "heading" ? `#${item.title}` : "?",
      );
    expect(ids(spaceInboxItems([input], new Set(), undefined, now))).toEqual([
      "awake",
      "woke",
      "#Snoozed",
    ]);
    expect(spaceInboxItems([input], new Set(), undefined, now).at(-1)).toMatchObject({
      key,
      collapsed: true,
      count: 2,
    });
    expect(ids(spaceInboxItems([input], new Set([key]), undefined, now)).slice(-3)).toEqual([
      "#Snoozed",
      "asleep",
      "asking",
    ]);
  });
  it("keeps an empty space visible and selectable by its own id without a fold toggle", () => {
    const empty = space();
    expect(spaceInboxItems([empty])).toEqual([
      { type: "heading", key: empty.id, title: empty.name, space: empty },
    ]);
    // A Space with no rows beneath it (empty, or only top-row pins) ignores any saved fold key.
    expect(spaceInboxItems([empty], new Set([spaceHeadingKey(empty.id)]))).toEqual([
      { type: "heading", key: empty.id, title: empty.name, space: empty },
    ]);
    // Saved sections still sit under the Space heading, so they remain foldable.
    const sectioned = space({
      botSections: [
        {
          id: "ideas",
          name: "Ideas",
          position: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const folded = spaceInboxItems([sectioned], new Set([spaceHeadingKey(sectioned.id)]));
    expect(folded).toEqual([
      {
        type: "heading",
        key: sectioned.id,
        title: sectioned.name,
        space: sectioned,
        collapsed: true,
        count: 0,
      },
    ]);
    expect(inboxHasNoChats(folded)).toBe(true);
  });

  it("folds a Space's chats, sections and snoozed chats under its heading", () => {
    const now = Date.parse("2026-11-07T12:00:00.000Z");
    const work = space({
      botSections: [
        {
          id: "ideas",
          name: "Ideas",
          position: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      bots: [
        { ...bot, id: "filed", sectionId: "ideas" },
        { ...bot, id: "loose" },
        { ...bot, id: "asleep", snoozedUntil: "2026-11-08T09:00:00.000Z" },
      ],
    });
    const home = space({ id: "space-home", name: "Home", isDefault: true, bots: [bot] });
    const ids = (items: ReturnType<typeof spaceInboxItems>) =>
      items.map((item) =>
        item.type === "bot" ? item.bot.id : item.type === "heading" ? `#${item.title}` : "?",
      );
    expect(ids(spaceInboxItems([work, home], new Set(), undefined, now))).toEqual([
      "#Work",
      "#Ideas",
      "filed",
      "#Unassigned",
      "loose",
      "#Snoozed",
      "#Home",
      "bot-1",
    ]);
    const folded = spaceInboxItems(
      [work, home],
      new Set([spaceHeadingKey(work.id)]),
      undefined,
      now,
    );
    expect(spaceHeadingKey(work.id)).toBe("space:space-work");
    expect(ids(folded)).toEqual(["#Work", "#Home", "bot-1"]);
    // The folded heading counts every chat it hides, so the list doesn't read as empty.
    expect(folded[0]).toMatchObject({ collapsed: true, count: 3 });
    expect(inboxHasNoChats(spaceInboxItems([work], new Set([spaceHeadingKey(work.id)])))).toBe(
      false,
    );
  });

  it("keeps the only empty default space visible without offering deletion", () => {
    const personal = space({ isDefault: true, canDelete: true });
    const items = spaceInboxItems([personal]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "heading", space: personal });
    expect(canDeleteInboxSpace(personal)).toBe(false);
    expect(inboxNeedsCreateHint(items)).toBe(true);
  });

  it("does not ask for a create hint once a space has a bot", () => {
    expect(inboxNeedsCreateHint(spaceInboxItems([space({ isDefault: true, bots: [bot] })]))).toBe(
      false,
    );
    expect(inboxNeedsCreateHint([])).toBe(false);
  });

  it("renders space actions once, separate from pinned and named bot sections", () => {
    const work = space({
      bots: [
        { ...bot, pinned: true },
        { ...bot, id: "bot-2", sectionId: "section-1" },
      ],
      botSections: [
        {
          id: "section-1",
          name: "Research",
          position: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const headings = spaceInboxItems([work]).filter((item) => item.type === "heading");
    expect(headings.map((item) => item.title)).toEqual(["Work", "Pinned", "Research"]);
    expect(headings.filter((item) => item.space)).toEqual([
      {
        type: "heading",
        key: work.id,
        title: work.name,
        space: work,
        collapsed: false,
        count: 2,
      },
    ]);
  });

  it("keeps empty section headings actionable only in the selected space", () => {
    const section = {
      id: "empty",
      name: "Old ideas",
      position: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const current = space({
      bots: [
        { ...bot, pinned: true },
        { ...bot, id: "loose" },
      ],
      botSections: [section],
    });
    const other = space({ id: "other", botSections: [{ ...section, id: "other-section" }] });
    const headings = spaceInboxItems([current, other], new Set(), current.id).filter(
      (item) => item.type === "heading",
    );
    expect(headings.find((item) => item.title === "Old ideas")).toMatchObject({
      sectionId: "empty",
    });
    expect(headings.filter((item) => item.sectionId).map((item) => item.sectionId)).toEqual([
      "empty",
    ]);
    expect(
      spaceInboxItems([current]).some((item) => item.type === "heading" && item.sectionId),
    ).toBe(false);
    expect(
      spaceInboxItems([space({ isDefault: true, botSections: [section] })], new Set(), current.id),
    ).toContainEqual({
      type: "heading",
      key: `${current.id}:section:empty`,
      title: "Old ideas",
      sectionId: "empty",
      collapsed: false,
      count: 0,
    });
  });

  it("keeps populated default-space chrome minimal and retains group rows", () => {
    const group = {
      id: "group-1",
      name: "Planning",
      preview: "",
      pinned: false,
      sectionId: null,
      archivedAt: null,
      unread: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
      members: [],
    };
    const items = spaceInboxItems([space({ isDefault: true, bots: [bot], groups: [group] })]);
    expect(items.map((item) => item.type)).toEqual(["bot", "group"]);
    expect(items[0]).toMatchObject({ type: "bot", bot });
  });

  it("lists created bots as peers in roster order, ignoring saved parent collapse state", () => {
    const chief = { ...bot, id: "chief", parentBotId: null };
    const created = { ...bot, id: "created", parentBotId: "chief" };
    const peer = { ...bot, id: "peer", parentBotId: null };
    const items = spaceInboxItems(
      [space({ isDefault: true, bots: [created, peer, chief] })],
      new Set(["chief"]),
    );
    expect(items).toEqual([
      { type: "bot", bot: created },
      { type: "bot", bot: peer },
      { type: "bot", bot: chief },
    ]);
  });

  it("collapses one section heading and counts its chats", () => {
    const work = space({
      bots: [
        { ...bot, id: "pinned", pinned: true },
        { ...bot, id: "parent", sectionId: "section-1" },
        { ...bot, id: "child", parentBotId: "parent", sectionId: "section-1" },
        { ...bot, id: "loose" },
      ],
      botSections: [
        {
          id: "section-1",
          name: "Research",
          position: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const rows = (collapsed: Set<string>) =>
      spaceInboxItems([work], collapsed).map((item) =>
        item.type === "heading"
          ? [item.title, item.collapsed, item.count]
          : item.type === "bot"
            ? item.bot.id
            : item.type,
      );
    expect(rows(new Set())).toEqual([
      ["Work", false, 4],
      ["Pinned", false, 1],
      "pinned",
      ["Research", false, 2],
      "parent",
      "child",
      ["Unassigned", false, 1],
      "loose",
    ]);
    // A section key, or the bare Space id, never folds the whole Space.
    expect(
      rows(new Set([work.id, `${work.id}:section:section-1`, `${work.id}:unassigned`])),
    ).toEqual([
      ["Work", false, 4],
      ["Pinned", false, 1],
      "pinned",
      ["Research", true, 2],
      ["Unassigned", true, 1],
    ]);
    expect(rows(new Set([`${work.id}:pinned`]))).toEqual([
      ["Work", false, 4],
      ["Pinned", true, 1],
      ["Research", false, 2],
      "parent",
      "child",
      ["Unassigned", false, 1],
      "loose",
    ]);
  });

  it("does not ask for a create hint when every section with chats is collapsed", () => {
    const personal = space({ isDefault: true, bots: [{ ...bot, pinned: true }, bot] });
    const items = spaceInboxItems(
      [personal],
      new Set([`${personal.id}:pinned`, `${personal.id}:unassigned`]),
    );
    expect(items.every((item) => item.type === "heading")).toBe(true);
    expect(inboxNeedsCreateHint(items)).toBe(false);
    // A failed refresh must keep these headings, or the collapsed chats can't be reached.
    expect(inboxHasNoChats(items)).toBe(false);
    expect(inboxHasNoChats(spaceInboxItems([space()]))).toBe(true);
    expect(inboxHasNoChats([])).toBe(true);
  });

  it("keeps empty spaces beside a populated space", () => {
    const personal = space({ id: "personal", isDefault: true, bots: [bot] });
    expect(spaceInboxItems([personal, space()]).map((item) => item.type)).toEqual([
      "heading",
      "bot",
      "heading",
    ]);
  });

  it.each([undefined, false])("hides deletion unless ownership is explicit (%s)", (canDelete) => {
    expect(canDeleteInboxSpace(space({ canDelete }))).toBe(false);
  });

  it("offers deletion for an explicitly authorized non-default space", () => {
    expect(canDeleteInboxSpace(space())).toBe(true);
  });

  it("offers deletion for a space that still has bots, which go with it", () => {
    expect(canDeleteInboxSpace(space({ hasContent: true, bots: [bot] }))).toBe(true);
  });

  it("names every bot deletion removes, not only the visible ones", () => {
    expect(deleteSpaceTitle(space({ bots: [bot], botCount: 3 }))).toBe(
      "Delete Work and its 3 bots?",
    );
    expect(deleteSpaceTitle(space({ bots: [], botCount: 1 }))).toBe("Delete Work and its bot?");
    expect(deleteSpaceTitle(space({ bots: [bot], botCount: 0 }))).toBe("Delete Work?");
    // Older servers send no count; fall back to the listed bots.
    expect(deleteSpaceTitle(space({ bots: [bot] }))).toBe("Delete Work and its bot?");
  });

  it("never offers deletion for the default space", () => {
    expect(canDeleteInboxSpace(space({ isDefault: true }))).toBe(false);
  });
});

describe("removeInboxSpace", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(selectedSpaceId).mockReturnValue("space-work");
    vi.mocked(rpc).mockResolvedValue({ ok: true, activeSpaceId: "personal" });
    vi.mocked(selectSpace).mockResolvedValue(true);
    vi.mocked(adoptDeletedSpaceFallback).mockResolvedValue(true);
  });

  it("awaits saving the server fallback before refreshing a deleted current space", async () => {
    let finishSelection!: Deferred<boolean>;
    vi.mocked(selectSpace).mockImplementation(() => {
      finishSelection = deferred<boolean>();
      return finishSelection.promise;
    });
    const refresh = vi.fn(async () => undefined);
    const removing = removeInboxSpace("space-work", refresh);
    await vi.waitFor(() => expect(selectSpace).toHaveBeenCalledWith("personal"));
    expect(refresh).not.toHaveBeenCalled();
    finishSelection.resolve(true);
    await expect(removing).resolves.toBeNull();
    expect(rpc).toHaveBeenCalledWith(
      "spaces/remove",
      { spaceId: "space-work" },
      { requestContext: { headers: { "x-rakazo-space-id": "space-work" } } },
    );
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps the selection when deleting another space", async () => {
    vi.mocked(selectedSpaceId).mockReturnValue("personal");
    const refresh = vi.fn(async () => undefined);
    await expect(removeInboxSpace("space-work", refresh)).resolves.toBeNull();
    expect(selectSpace).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("adopts and refreshes the server fallback when direct persistence fails", async () => {
    vi.mocked(selectSpace).mockResolvedValue(false);
    const refresh = vi.fn(async () => undefined);
    await expect(removeInboxSpace("space-work", refresh)).resolves.toBeNull();
    expect(adoptDeletedSpaceFallback).toHaveBeenCalledWith("personal");
    expect(refresh).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledOnce();
  });

  it("retains a retry when neither fallback recovery write is durable", async () => {
    vi.mocked(selectSpace).mockResolvedValue(false);
    vi.mocked(adoptDeletedSpaceFallback).mockResolvedValue(false);
    const refresh = vi.fn(async () => undefined);
    const recoveryId = await removeInboxSpace("space-work", refresh);
    expect(recoveryId).toBe("personal");
    expect(refresh).toHaveBeenCalledOnce();
    vi.mocked(adoptDeletedSpaceFallback).mockResolvedValue(true);
    await expect(retryInboxSpaceFallback(recoveryId!, refresh)).resolves.toBe(true);
    expect(adoptDeletedSpaceFallback).toHaveBeenCalledTimes(2);
    expect(adoptDeletedSpaceFallback).toHaveBeenLastCalledWith("personal");
    expect(selectSpace).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it("keeps the retry visible when fallback persistence still fails", async () => {
    vi.mocked(adoptDeletedSpaceFallback).mockResolvedValue(false);
    const refresh = vi.fn(async () => undefined);
    await expect(retryInboxSpaceFallback("personal", refresh)).resolves.toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("selects an empty inbox without creating a bot or starting onboarding", async () => {
    const refresh = vi.fn(async () => undefined);
    await expect(selectInboxSpace("space-work", refresh, selectSpace)).resolves.toBe(true);
    expect(selectSpace).toHaveBeenCalledWith("space-work");
    expect(refresh).toHaveBeenCalledOnce();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not refresh when selecting an empty space fails", async () => {
    vi.mocked(selectSpace).mockResolvedValue(false);
    const refresh = vi.fn(async () => undefined);
    await expect(selectInboxSpace("space-work", refresh, selectSpace)).resolves.toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("also adopts the fallback when native selection throws", async () => {
    vi.mocked(selectSpace).mockRejectedValue(new Error("storage unavailable"));
    const refresh = vi.fn(async () => undefined);
    await expect(removeInboxSpace("space-work", refresh)).resolves.toBeNull();
    expect(adoptDeletedSpaceFallback).toHaveBeenCalledWith("personal");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("leaves selection and inbox unchanged when deletion is rejected", async () => {
    vi.mocked(rpc).mockRejectedValue(new Error("Space is not empty"));
    const refresh = vi.fn(async () => undefined);
    await expect(removeInboxSpace("space-work", refresh)).rejects.toThrow("Space is not empty");
    expect(selectSpace).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("inbox attention pills", () => {
  beforeEach(() => mobileLogoAvatarActivity.clear());

  it("does not count a read legacy row with a routine wait and no waiting indicator", () => {
    const waiting = { ...bot, status: "waiting_input", sectionId: "custom" };
    const items = spaceInboxItems([
      space({
        isDefault: true,
        bots: [
          waiting,
          ...Array.from({ length: 20 }, (_, index) => ({ ...bot, id: `loose-${index}` })),
        ],
        botSections: [
          {
            id: "custom",
            name: "Research",
            position: 0,
            createdAt: bot.updatedAt,
            updatedAt: bot.updatedAt,
          },
        ],
      }),
    ]);
    const signals = items.map(inboxSignal);
    expect(signals.every((signal) => signal.unread === 0 && signal.attention === 0)).toBe(true);
    expect(offscreenUnreads(signals, { first: 0, last: 0 })).toEqual({
      above: undefined,
      below: undefined,
    });
    expect(offscreenUnreads(signals, { first: 10, last: 20 })).toEqual({
      above: undefined,
      below: undefined,
    });
  });

  it("still jumps to a genuinely waiting avatar above or below the viewport", () => {
    const waiting = { ...bot, avatarSet: "rakazo" as const, status: "waiting_input" };
    const signals = [
      inboxSignal({ type: "heading", key: "custom", title: "Research" }),
      inboxSignal({ type: "bot", bot: waiting }),
      { unread: 0, attention: 0 },
    ];
    expect(offscreenUnreads(signals, { first: 0, last: 0 }).below).toEqual({
      kind: "attention",
      count: 1,
      index: 1,
    });
    expect(offscreenUnreads(signals, { first: 2, last: 2 }).above).toEqual({
      kind: "attention",
      count: 1,
      index: 1,
    });
    expect(inboxSignal({ type: "pinned", chats: [{ kind: "bot", bot: waiting }] })).toEqual({
      unread: 0,
      attention: 1,
    });
  });

  it("honors live activity instead of a stale waiting status, including pinned chats", () => {
    mobileLogoAvatarActivity.hydrate("test", {
      threadId: bot.threadId,
      botId: bot.id,
      cursor: 1,
      run: { id: "run", botId: bot.id, status: "running", trigger: "user" },
    });
    const waiting = { ...bot, avatarSet: "rakazo" as const, status: "waiting_input" };
    expect(inboxSignal({ type: "bot", bot: waiting }).attention).toBe(0);
    expect(inboxSignal({ type: "pinned", chats: [{ kind: "bot", bot: waiting }] }).attention).toBe(
      0,
    );
    mobileLogoAvatarActivity.clear();
  });

  it("follows background suppression and live waits without changing unread counts", () => {
    const waiting = { ...bot, avatarSet: "rakazo" as const, status: "waiting_input", unread: true };
    const snapshot = {
      threadId: bot.threadId,
      botId: bot.id,
      cursor: 1,
      run: {
        id: "run",
        botId: bot.id,
        status: "waiting_input" as const,
        trigger: "tickets" as const,
      },
    };
    mobileLogoAvatarActivity.hydrate("test", snapshot);
    expect(inboxSignal({ type: "bot", bot: waiting })).toEqual({ unread: 1, attention: 0 });
    mobileLogoAvatarActivity.hydrate("test", {
      ...snapshot,
      cursor: 2,
      run: { ...snapshot.run, trigger: "user" },
    });
    expect(inboxSignal({ type: "bot", bot: { ...waiting, status: "idle" } })).toEqual({
      unread: 1,
      attention: 1,
    });
    mobileLogoAvatarActivity.clear();
  });

  it("does not count rows removed by a collapsed section or an archived avatar", () => {
    const waiting = { ...bot, avatarSet: "rakazo" as const, pinned: true, status: "waiting_input" };
    const items = spaceInboxItems([space({ bots: [waiting] })], new Set(["space-work:pinned"]));
    expect(items.map(inboxSignal).every((signal) => signal.attention === 0)).toBe(true);
    expect(
      inboxSignal({ type: "bot", bot: { ...waiting, archivedAt: bot.updatedAt } }).attention,
    ).toBe(0);
  });
});

it("keeps a snoozed chat out of the off-screen unread pills", () => {
  const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  expect(inboxSignal({ type: "bot", bot: { ...bot, unread: true, snoozedUntil: later } })).toEqual({
    unread: 0,
    attention: 0,
  });
  expect(inboxSignal({ type: "bot", bot: { ...bot, unread: true } }).unread).toBe(1);
});
