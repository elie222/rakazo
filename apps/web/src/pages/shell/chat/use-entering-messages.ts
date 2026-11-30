import type { ThreadMessage } from "@rakazo/contracts";
import { useCallback, useState } from "react";
import { isPendingSendMessage, messageText } from "../../../lib/composer/pending-send";

/** A stored message older than this when it shows up came from a catch-up, not a live arrival. */
const ARRIVAL_WINDOW_MS = 10_000;

type Known = {
  /** Every loaded message, shown or not, so a row that is only revealed is not an arrival. */
  ids: readonly string[];
  /** The words of each pending send, to recognise the stored message that replaces it. */
  pendingTexts: ReadonlyMap<string, string>;
};

/**
 * The messages that arrived at the end of a chat that already had messages. Opening a chat, a
 * history load, older rows, a catch-up of old messages and a loaded row that is only revealed are
 * not arrivals, and the stored message that replaces a pending send is the same bubble, not a new
 * one.
 */
export function arrivedRowIds(previous: Known, rows: readonly ThreadMessage[], now: number) {
  if (!previous.ids.length) return [];
  const known = new Set(previous.ids);
  // A pending send is drawn last, so a message that lands while it waits sits before it.
  const lastKnown = rows.findLastIndex((row) => known.has(row.id) && !isPendingSendMessage(row));
  if (lastKnown === -1) return [];
  const present = new Set(rows.map((row) => row.id));
  const replacedTexts = [...previous.pendingTexts]
    .filter(([id]) => !present.has(id))
    .map(([, text]) => text);
  return rows
    .slice(lastKnown + 1)
    .filter((row) => {
      if (known.has(row.id)) return false;
      const replaced = row.role === "user" ? replacedTexts.indexOf(messageText(row)) : -1;
      if (replaced !== -1) {
        replacedTexts.splice(replaced, 1);
        return false;
      }
      return now - Date.parse(row.createdAt) < ARRIVAL_WINDOW_MS;
    })
    .map((row) => row.id);
}

/**
 * Ids of the rows that should play their enter motion, and a callback that retires one once it
 * has played, so a row that remounts later stays still. `rows` are the chat's messages in order,
 * `unshown` the loaded ones folded out of it, and only a row in `animated` can enter.
 */
export function useEnteringMessages(
  rows: readonly ThreadMessage[],
  unshown: readonly ThreadMessage[],
  animated: ReadonlySet<string>,
) {
  const [state, setState] = useState<{ known: Known; entering: ReadonlySet<string> }>({
    known: { ids: [], pendingTexts: new Map() },
    entering: new Set(),
  });
  const ids = [...rows, ...unshown].map((row) => row.id);
  const previous = state.known.ids;
  if (ids.length !== previous.length || ids.some((id, index) => id !== previous[index])) {
    // With reduced motion no animation runs, so nothing would ever retire the row.
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const arrived = reducedMotion ? [] : arrivedRowIds(state.known, rows, Date.now());
    const entering = new Set(state.entering);
    // A row drawn without the motion (a voice chat, a row with nothing to show) never retires.
    for (const id of arrived) if (animated.has(id)) entering.add(id);
    for (const id of entering) if (!ids.includes(id)) entering.delete(id);
    const pendingTexts = new Map(
      rows.filter(isPendingSendMessage).map((row) => [row.id, messageText(row)]),
    );
    setState({ known: { ids, pendingTexts }, entering });
  }
  const played = useCallback(
    (id: string) =>
      setState((current) => {
        if (!current.entering.has(id)) return current;
        const entering = new Set(current.entering);
        entering.delete(id);
        return { ...current, entering };
      }),
    [],
  );
  return { entering: state.entering, played };
}
