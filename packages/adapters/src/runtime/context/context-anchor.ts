import type { ContextMessage } from "./context-selection.js";

interface SelectionGroup {
  indexes: number[];
  tokens: number;
}

/**
 * Keep the history start pinned to an anchor so the provider's cached prefix doesn't rewrite
 * on every turn. Extends backward to the prior anchor within the earlier budget; if that
 * exceeds the budget, snaps forward to the next anchor within the optional earlier suffix.
 */
export function snapHistoryAnchor<T extends ContextMessage>(params: {
  groups: readonly SelectionGroup[];
  messages: readonly T[];
  selected: Set<SelectionGroup>;
  protectedGroupIndexes: ReadonlySet<number>;
  windowEnd: number;
  recentFloorIndex: number;
  currentStart: number;
  earlierTokens: number;
  available: number;
  used: number;
  anchor: (message: ContextMessage) => boolean;
}): number {
  const {
    groups,
    messages,
    selected,
    protectedGroupIndexes,
    windowEnd,
    recentFloorIndex,
    currentStart,
    earlierTokens,
    available,
    anchor,
  } = params;
  let used = params.used;
  const firstKept = groups.findIndex(
    (g, i) => i > windowEnd && selected.has(g) && messages[g.indexes[0]!]!.role !== "system",
  );
  if (windowEnd < 0 || firstKept < 0 || anchor(messages[groups[firstKept]!.indexes[0]!]!))
    return used;

  const extension: SelectionGroup[] = [];
  let extra = 0;
  for (let i = windowEnd; i >= 0; i--) {
    const group = groups[i]!;
    if (selected.has(group)) continue;
    extra += group.tokens;
    if (extra > earlierTokens || used + extra > available) break;
    extension.push(group);
    if (anchor(messages[group.indexes[0]!]!)) {
      for (const kept of extension) selected.add(kept);
      return used + extra;
    }
  }

  const trimmed: SelectionGroup[] = [];
  for (let i = firstKept; i < recentFloorIndex; i++) {
    const group = groups[i]!;
    const at = group.indexes[0]!;
    if (!selected.has(group) || messages[at]!.role === "system") continue;
    if (at >= currentStart || protectedGroupIndexes.has(at)) break;
    if (anchor(messages[at]!)) {
      for (const drop of trimmed) {
        selected.delete(drop);
        used -= drop.tokens;
      }
      return used;
    }
    trimmed.push(group);
  }
  return used;
}
