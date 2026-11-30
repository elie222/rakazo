import type { ThreadMessage } from "@rakazo/contracts";
import { useCallback, useState } from "react";
import { isPendingSendMessage } from "../../../lib/composer/pending-send";

/** A stored message older than this when it shows up came from a catch-up, not a live arrival. */
const ARRIVAL_WINDOW_MS = 10_000;

type Row = Pick<ThreadMessage, "id" | "role" | "createdAt">;

/**
 * The rows that arrived at the end of a chat that was already showing rows. Opening a chat, a
 * history load, older rows and a catch-up of old messages are not arrivals, and the stored message
 * that replaces a pending send is the same bubble, not a new one.
 */
export function arrivedRowIds(previous: readonly string[], rows: readonly Row[], now: number) {
  if (!previous.length) return [];
  const known = new Set(previous);
  const lastKnown = rows.findLastIndex((row) => known.has(row.id));
  if (lastKnown === -1) return [];
  const present = new Set(rows.map((row) => row.id));
  let replacedPending = previous.filter(
    (id) => !present.has(id) && isPendingSendMessage({ id }),
  ).length;
  return rows
    .slice(lastKnown + 1)
    .filter((row) => {
      if (row.role === "user" && replacedPending > 0) {
        replacedPending -= 1;
        return false;
      }
      return now - Date.parse(row.createdAt) < ARRIVAL_WINDOW_MS;
    })
    .map((row) => row.id);
}

/**
 * Ids of the rows that should play their enter motion, and a callback that retires one once it
 * has played, so a row that remounts later stays still.
 */
export function useEnteringMessages(rows: readonly Row[]) {
  const [state, setState] = useState<{ ids: string[]; entering: ReadonlySet<string> }>({
    ids: [],
    entering: new Set(),
  });
  const ids = rows.map((row) => row.id);
  if (ids.length !== state.ids.length || ids.some((id, index) => id !== state.ids[index])) {
    // With reduced motion no animation runs, so nothing would ever retire the row.
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const arrived = reducedMotion ? [] : arrivedRowIds(state.ids, rows, Date.now());
    const entering = new Set(state.entering);
    for (const id of arrived) entering.add(id);
    for (const id of entering) if (!ids.includes(id)) entering.delete(id);
    setState({ ids, entering });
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
