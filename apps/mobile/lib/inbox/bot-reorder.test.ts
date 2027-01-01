import { describe, expect, it } from "vitest";
import type { MobileBot, MobileBotSection } from "../api/mobile-types";
import {
  applyBotReorder,
  buildReorderEntries,
  canReorderSpace,
  overlayBotOrder,
  reorderBoundsForIndex,
} from "./bot-reorder";
import type { InboxSpace } from "./inbox-spaces";

function makeBot(id: string, overrides: Partial<MobileBot> = {}): MobileBot {
  return {
    id,
    name: id,
    color: "#111111",
    avatarSet: "classic",
    pinned: false,
    sectionId: null,
    unread: false,
    preview: "",
    status: "idle",
    updatedAt: null,
    snoozedUntil: null,
    ...overrides,
  } as MobileBot;
}

function makeSection(id: string, name: string, position = 0): MobileBotSection {
  return {
    id,
    name,
    position,
    createdAt: "2026-06-01T00:00:00Z",
    updatedAt: "2026-06-01T00:00:00Z",
  };
}

function makeSpace(overrides: Partial<InboxSpace> = {}): InboxSpace {
  return {
    id: "space-1",
    name: "Personal",
    isDefault: true,
    hasContent: true,
    bots: [],
    groups: [],
    botSections: [],
    ...overrides,
  };
}

describe("bot-reorder", () => {
  it("keeps arrivals and updated bot details during a pending reorder and the next drag", () => {
    const a = makeBot("a");
    const b = makeBot("b");
    const c = makeBot("c");
    const updated = makeBot("b", { unread: true });
    const bots = overlayBotOrder([a, c, updated], [b, makeBot("removed"), a]);
    expect(bots).toEqual([updated, c, a]);
    const entries = buildReorderEntries([makeSpace({ bots })], 0);
    expect(applyBotReorder(entries, bots, 1, 0)).toMatchObject({
      expectedBotIds: ["b", "c", "a"],
      botIds: ["c", "b", "a"],
    });
  });

  it("reports whether a space has anything to reorder", () => {
    const now = Date.parse("2026-06-01T12:00:00Z");
    expect(canReorderSpace(makeSpace({ bots: [makeBot("a")] }), now)).toBe(false);
    expect(canReorderSpace(makeSpace({ bots: [makeBot("a"), makeBot("b")] }), now)).toBe(true);
    expect(
      canReorderSpace(
        makeSpace({
          bots: [makeBot("a")],
          botSections: [makeSection("sec-1", "Work", 0)],
        }),
        now,
      ),
    ).toBe(true);
    // A single pinned bot with a section cannot move into the section.
    expect(
      canReorderSpace(
        makeSpace({
          bots: [makeBot("a", { pinned: true })],
          botSections: [makeSection("sec-1", "Work", 0)],
        }),
        now,
      ),
    ).toBe(false);
  });

  it("keeps pinned bots clamped to Pinned and unpinned bots clamped to unpinned sections", () => {
    const space = makeSpace({
      botSections: [makeSection("sec-1", "Work", 0)],
      bots: [
        makeBot("p1", { pinned: true }),
        makeBot("p2", { pinned: true }),
        makeBot("w1", { sectionId: "sec-1" }),
        makeBot("u1"),
      ],
    });
    const entries = buildReorderEntries([space]);
    const keys = entries.map((e) => e.key);
    expect(keys).toEqual([
      "space-1:pinned",
      "bot:p1",
      "bot:p2",
      "space-1:section:sec-1",
      "bot:w1",
      "space-1:unassigned",
      "bot:u1",
    ]);

    expect(reorderBoundsForIndex(entries, 1)).toEqual({ minIndex: 1, maxIndex: 2 });
    expect(reorderBoundsForIndex(entries, 4)).toEqual({ minIndex: 4, maxIndex: 6 });
    expect(reorderBoundsForIndex(entries, 6)).toEqual({ minIndex: 4, maxIndex: 6 });
  });

  it("reorders pinned bots without altering unpinned or snoozed bots", () => {
    const now = Date.parse("2026-06-01T12:00:00Z");
    const space = makeSpace({
      bots: [
        makeBot("p1", { pinned: true }),
        makeBot("p2", { pinned: true }),
        makeBot("snoozed", { snoozedUntil: "2026-06-02T12:00:00Z" }),
        makeBot("u1"),
      ],
    });
    const entries = buildReorderEntries([space], now);
    const result = applyBotReorder(entries, space.bots, 1, 2);
    expect(result).not.toBeNull();
    expect(result?.botIds).toEqual(["p2", "p1", "snoozed", "u1"]);
    expect(result?.expectedBotIds).toEqual(["p1", "p2", "snoozed", "u1"]);
    expect(result?.sectionChanged).toBe(false);
  });

  it("moves an unpinned bot across sections and into an empty Unassigned drop target", () => {
    const space = makeSpace({
      botSections: [makeSection("sec-1", "Work", 0), makeSection("sec-2", "Home", 1)],
      bots: [makeBot("w1", { sectionId: "sec-1" }), makeBot("w2", { sectionId: "sec-1" })],
    });
    const entries = buildReorderEntries([space]);
    expect(entries.map((e) => e.key)).toEqual([
      "space-1:section:sec-1",
      "bot:w1",
      "bot:w2",
      "space-1:section:sec-2",
      "space-1:unassigned",
    ]);

    // Drag w1 into empty Home section (index 3 -> lands after Home heading).
    const movedHome = applyBotReorder(entries, space.bots, 1, 3);
    expect(movedHome?.sectionChanged).toBe(true);
    expect(movedHome?.nextSectionId).toBe("sec-2");
    expect(movedHome?.botIds).toEqual(["w2", "w1"]);

    // Drag w1 into empty Unassigned section (index 4 -> lands after Unassigned heading).
    const movedUnassigned = applyBotReorder(entries, space.bots, 1, 4);
    expect(movedUnassigned?.sectionChanged).toBe(true);
    expect(movedUnassigned?.nextSectionId).toBeNull();
    expect(movedUnassigned?.botIds).toEqual(["w2", "w1"]);
  });

  it("prevents dragging bots across different spaces", () => {
    const s1 = makeSpace({
      id: "space-1",
      name: "Personal",
      bots: [makeBot("a"), makeBot("b")],
    });
    const s2 = makeSpace({
      id: "space-2",
      name: "Team",
      isDefault: false,
      bots: [makeBot("c"), makeBot("d")],
    });
    const entries = buildReorderEntries([s1, s2]);
    // Entries: space:space-1, bot:a, bot:b, space:space-2, bot:c, bot:d
    expect(reorderBoundsForIndex(entries, 1)).toEqual({ minIndex: 1, maxIndex: 2 });
    expect(reorderBoundsForIndex(entries, 4)).toEqual({ minIndex: 4, maxIndex: 5 });
  });

  it("clamps read-only bots to their current section while allowing same-section reorder", () => {
    const space = makeSpace({
      botSections: [makeSection("sec-1", "Work", 0), makeSection("sec-2", "Home", 1)],
      bots: [
        makeBot("w1", { sectionId: "sec-1", canEdit: false }),
        makeBot("w2", { sectionId: "sec-1", canEdit: false }),
        makeBot("h1", { sectionId: "sec-2", canEdit: true }),
      ],
    });
    const entries = buildReorderEntries([space]);
    // Entries: sec-1 heading (0), w1 (1), w2 (2), sec-2 heading (3), h1 (4), unassigned heading (5)
    expect(reorderBoundsForIndex(entries, 1)).toEqual({ minIndex: 1, maxIndex: 2 });
    expect(reorderBoundsForIndex(entries, 4)).toEqual({ minIndex: 1, maxIndex: 5 });
    expect(
      canReorderSpace(
        makeSpace({
          botSections: [makeSection("sec-1", "Work", 0)],
          bots: [makeBot("only", { canEdit: false })],
        }),
      ),
    ).toBe(false);
  });

  it("keeps hidden base bots (e.g. in-flight archives) in place when applying reorder", () => {
    const baseBots = [makeBot("a"), makeBot("archiving"), makeBot("b")];
    const displaySpace = makeSpace({ bots: [makeBot("a"), makeBot("b")] });
    const entries = buildReorderEntries([displaySpace]);
    const result = applyBotReorder(entries, baseBots, 0, 1);
    expect(result?.botIds).toEqual(["b", "archiving", "a"]);
    expect(result?.expectedBotIds).toEqual(["a", "archiving", "b"]);
  });
});
