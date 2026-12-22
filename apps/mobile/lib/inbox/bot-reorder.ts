import { t } from "@lingui/core/macro";
import type { SpaceBot } from "@rakazo/contracts";
import { chatSnoozed, groupBotsForSidebar } from "@rakazo/core";
import type { MobileBot } from "../api/mobile-types";
import type { InboxSpace } from "./inbox-spaces";

export type ReorderEntry =
  | { kind: "space-heading"; key: string; spaceId: string; title: string }
  | {
      kind: "group-heading";
      key: string;
      spaceId: string;
      pinned: boolean;
      sectionId: string | null;
      title: string;
    }
  | {
      kind: "bot";
      key: string;
      spaceId: string;
      pinned: boolean;
      sectionId: string | null;
      bot: MobileBot | SpaceBot;
    };

type ReorderBounds = {
  minIndex: number;
  maxIndex: number;
};

type BotReorderResult<T extends MobileBot | SpaceBot = MobileBot | SpaceBot> = {
  bots: T[];
  botIds: string[];
  expectedBotIds: string[];
  movedBotId: string;
  sectionChanged: boolean;
  nextSectionId: string | null;
};

// Keep new arrivals in their current slots and apply pending moves only to surviving bots.
export function overlayBotOrder(
  bots: readonly (MobileBot | SpaceBot)[],
  overlay: readonly (MobileBot | SpaceBot)[],
) {
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const ordered: (MobileBot | SpaceBot)[] = [];
  for (const item of overlay) {
    const current = byId.get(item.id);
    if (!current) continue;
    byId.delete(item.id);
    ordered.push(
      current.sectionId === item.sectionId ? current : { ...current, sectionId: item.sectionId },
    );
  }
  let index = 0;
  return bots.map((bot) => (byId.has(bot.id) ? bot : ordered[index++]!));
}

function canChangeSection(bot: MobileBot | SpaceBot): boolean {
  return !("canEdit" in bot) || bot.canEdit !== false;
}

/** True when a space has at least two bots or an editable bot that can move between sections. */
export function canReorderSpace(
  space: Pick<InboxSpace, "bots" | "botSections">,
  now = Date.now(),
): boolean {
  const active = space.bots.filter((bot) => !chatSnoozed(bot, now));
  if (active.length >= 2) return true;
  return active.some((bot) => !bot.pinned && canChangeSection(bot)) && space.botSections.length > 0;
}

/**
 * Builds the flat list of headings and bot rows shown in mobile Reorder mode.
 * Snoozed bots stay out of the list (their relative positions are preserved when saving).
 */
export function buildReorderEntries(
  spaces: readonly InboxSpace[],
  now = Date.now(),
): ReorderEntry[] {
  const reorderable = spaces.filter((space) => space.bots.some((bot) => !chatSnoozed(bot, now)));
  const showSpaceHeadings = reorderable.length > 1 || reorderable.some((space) => !space.isDefault);
  const entries: ReorderEntry[] = [];

  for (const space of reorderable) {
    const activeBots = space.bots.filter((bot) => !chatSnoozed(bot, now));
    if (showSpaceHeadings) {
      entries.push({
        kind: "space-heading",
        key: `space:${space.id}`,
        spaceId: space.id,
        title: space.name,
      });
    }

    const groups = groupBotsForSidebar(activeBots, space.botSections, {
      includeEmptySections: true,
      labels: { pinned: t`Pinned`, unassigned: t`Unassigned` },
    });
    const hasPinned = groups.some((group) => group.key === "pinned");
    const hasUnassigned = groups.some((group) => group.key === "unassigned");
    const hasCustomSections = space.botSections.length > 0;

    for (const group of groups) {
      const pinned = group.key === "pinned";
      const sectionId = group.key.startsWith("section:")
        ? group.key.slice("section:".length)
        : null;
      if (group.title) {
        entries.push({
          kind: "group-heading",
          key: `${space.id}:${group.key}`,
          spaceId: space.id,
          pinned,
          sectionId,
          title: group.title,
        });
      }
      for (const bot of group.bots) {
        entries.push({
          kind: "bot",
          key: `bot:${bot.id}`,
          spaceId: space.id,
          pinned,
          sectionId,
          bot,
        });
      }
    }

    // Keep an Unassigned drop target whenever custom sections exist so a bot can leave a section.
    if (!hasUnassigned && hasCustomSections && activeBots.some((bot) => !bot.pinned)) {
      entries.push({
        kind: "group-heading",
        key: `${space.id}:unassigned`,
        spaceId: space.id,
        pinned: false,
        sectionId: null,
        title: hasPinned || hasCustomSections ? t`Unassigned` : "",
      });
    }
  }

  return entries;
}

/**
 * Valid target index range for dragging `entries[fromIndex]`.
 * Pinned bots stay inside their space's Pinned group; read-only bots stay inside their current
 * section; editable unpinned bots can cross sections within their space.
 */
export function reorderBoundsForIndex(
  entries: readonly ReorderEntry[],
  fromIndex: number,
): ReorderBounds | null {
  const entry = entries[fromIndex];
  if (entry?.kind !== "bot") return null;

  if (entry.pinned || !canChangeSection(entry.bot)) {
    let minIndex = fromIndex;
    let maxIndex = fromIndex;
    while (minIndex > 0) {
      const prev = entries[minIndex - 1];
      if (
        prev?.kind === "bot" &&
        prev.spaceId === entry.spaceId &&
        prev.pinned === entry.pinned &&
        prev.sectionId === entry.sectionId
      ) {
        minIndex -= 1;
      } else {
        break;
      }
    }
    while (maxIndex < entries.length - 1) {
      const next = entries[maxIndex + 1];
      if (
        next?.kind === "bot" &&
        next.spaceId === entry.spaceId &&
        next.pinned === entry.pinned &&
        next.sectionId === entry.sectionId
      ) {
        maxIndex += 1;
      } else {
        break;
      }
    }
    return { minIndex, maxIndex };
  }

  // Unpinned bot: find the span of unpinned entries (bots + group headings) in the same space.
  let spanStart = -1;
  let spanEnd = -1;
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    if (item.spaceId !== entry.spaceId) continue;
    if (item.kind === "space-heading") continue;
    if (item.pinned) continue;
    if (spanStart === -1) spanStart = i;
    spanEnd = i;
  }
  if (spanStart === -1 || spanEnd === -1) return null;

  // Never drop above the first unpinned group heading (if one starts the span).
  const minIndex = entries[spanStart]?.kind === "group-heading" ? spanStart + 1 : spanStart;
  return { minIndex, maxIndex: Math.max(minIndex, spanEnd) };
}

/**
 * Applies a drag from `fromIndex` to `toIndex` on `entries` and returns the updated space bot list
 * and section change, or null if the drop is a no-op.
 */
export function applyBotReorder<T extends MobileBot | SpaceBot>(
  entries: readonly ReorderEntry[],
  spaceBots: readonly T[],
  fromIndex: number,
  toIndex: number,
): BotReorderResult<T> | null {
  const bounds = reorderBoundsForIndex(entries, fromIndex);
  if (!bounds) return null;
  const clampedTo = Math.max(bounds.minIndex, Math.min(bounds.maxIndex, toIndex));
  const movedEntry = entries[fromIndex];
  if (movedEntry?.kind !== "bot") return null;
  if (clampedTo === fromIndex) return null;

  const nextEntries = [...entries];
  const [removed] = nextEntries.splice(fromIndex, 1);
  if (removed?.kind !== "bot") return null;
  nextEntries.splice(clampedTo, 0, removed);

  // Determine the moved bot's section from the nearest preceding unpinned group heading.
  let nextSectionId = movedEntry.bot.sectionId;
  if (!movedEntry.pinned) {
    nextSectionId = null;
    for (let i = clampedTo - 1; i >= 0; i--) {
      const item = nextEntries[i]!;
      if (item.spaceId !== movedEntry.spaceId) break;
      if (item.kind === "group-heading" && !item.pinned) {
        nextSectionId = item.sectionId;
        break;
      }
    }
  }

  const sectionChanged = !movedEntry.pinned && nextSectionId !== movedEntry.bot.sectionId;

  // Extract the new order of visible bots for this space.
  const orderedIds: string[] = [];
  for (const item of nextEntries) {
    if (item.kind === "bot" && item.spaceId === movedEntry.spaceId) {
      orderedIds.push(item.bot.id);
    }
  }
  const visibleSet = new Set(orderedIds);
  const byId = new Map(spaceBots.map((bot) => [bot.id, bot]));

  // Rebuild spaceBots keeping snoozed/hidden bots in place and replacing visible slots in order.
  let visibleCursor = 0;
  const nextBots: T[] = spaceBots.map((bot) => {
    if (!visibleSet.has(bot.id)) return bot;
    const nextId = orderedIds[visibleCursor++]!;
    const resolved = byId.get(nextId) ?? bot;
    if (resolved.id === movedEntry.bot.id && sectionChanged) {
      return { ...resolved, sectionId: nextSectionId };
    }
    return resolved;
  });

  const expectedBotIds = spaceBots.map((bot) => bot.id);
  const botIds = nextBots.map((bot) => bot.id);
  const orderChanged = botIds.some((id, index) => id !== expectedBotIds[index]);
  if (!orderChanged && !sectionChanged) return null;

  return {
    bots: nextBots,
    botIds,
    expectedBotIds,
    movedBotId: movedEntry.bot.id,
    sectionChanged,
    nextSectionId,
  };
}
