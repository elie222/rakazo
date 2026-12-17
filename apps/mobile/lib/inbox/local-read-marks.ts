import type { InboxChatKind } from "./inbox-swipe";
import { unreadOverrideKey } from "./inbox-swipe";

type ReadMarks = ReadonlyMap<string, { readonly unread: boolean }>;

type Mark = {
  unread: boolean;
  /** The latest write, or 0 once it failed; only its failure reverts the row. */
  token: number;
  pending: number;
  settledAt: number | null;
  /** The last write the server took that no load has shown yet; a failed newer one returns to it. */
  accepted: { unread: boolean; settledAt: number } | null;
  /** An inbox load began while a write was in flight, so its answer may predate the write. */
  staleLoad: boolean;
};

/**
 * Read state a chat screen just changed, shown on its inbox row at once instead of after the
 * server answers. A mark yields to the server only once a load that began after its write
 * settled has landed, so an earlier load still in flight cannot bring the old dot back.
 */
export function createLocalReadMarks() {
  let clock = 0;
  let loading = 0;
  let marks: ReadonlyMap<string, Mark> = new Map();
  const listeners = new Set<() => void>();
  const settledListeners = new Set<() => void>();
  const publish = (next: Map<string, Mark>) => {
    marks = next;
    for (const listener of listeners) listener();
  };

  return {
    /** Records the change now; call the result with whether the server accepted it. */
    write(kind: InboxChatKind, id: string, unread: boolean): (accepted: boolean) => void {
      const key = unreadOverrideKey(kind, id);
      const token = ++clock;
      const current = marks.get(key);
      publish(
        new Map(marks).set(key, {
          unread,
          token,
          pending: (current?.pending ?? 0) + 1,
          settledAt: null,
          accepted:
            current?.settledAt != null
              ? { unread: current.unread, settledAt: current.settledAt }
              : (current?.accepted ?? null),
          staleLoad: loading > 0 || (current?.staleLoad ?? false),
        }),
      );
      let finished = false;
      return (accepted) => {
        if (finished) return;
        finished = true;
        const mark = marks.get(key);
        if (!mark) return;
        const latest = mark.token === token;
        const lastAccepted = accepted ? { unread, settledAt: ++clock } : mark.accepted;
        if (!accepted && latest && !lastAccepted) {
          const next = new Map(marks);
          next.delete(key);
          publish(next);
          return;
        }
        const pending = mark.pending - 1;
        const settled = pending === 0;
        const failedLatest = !accepted && latest;
        const shown = mark.token === 0 || failedLatest ? lastAccepted : null;
        publish(
          new Map(marks).set(key, {
            ...mark,
            unread: shown?.unread ?? mark.unread,
            token: failedLatest ? 0 : mark.token,
            pending,
            settledAt: settled ? (shown?.settledAt ?? lastAccepted?.settledAt ?? ++clock) : null,
            accepted: lastAccepted,
            staleLoad: settled ? false : mark.staleLoad,
          }),
        );
        if (settled && mark.staleLoad) for (const listener of settledListeners) listener();
      };
    },
    /** Call as an inbox load starts, and `endLoad` with its stamp once it ends. */
    beginLoad(): number {
      const stamp = ++clock;
      loading += 1;
      // Rows never read this flag, so it changes in place without re-rendering them.
      for (const mark of marks.values()) if (mark.pending > 0) mark.staleLoad = true;
      return stamp;
    },
    /** `applied` when the load's rows replaced the inbox's. */
    endLoad(stamp: number, applied: boolean) {
      loading -= 1;
      if (!applied) return;
      // Rows never read `accepted`; a load that began after it already shows it.
      for (const mark of marks.values()) {
        if (mark.accepted && mark.accepted.settledAt < stamp) mark.accepted = null;
      }
      const next = new Map(
        [...marks].filter(
          ([, mark]) => mark.pending > 0 || mark.settledAt === null || mark.settledAt > stamp,
        ),
      );
      if (next.size !== marks.size) publish(next);
    },
    snapshot: (): ReadMarks => marks,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** A write settled after a load that may have missed it; the inbox reloads to catch up. */
    onSettledAfterLoad(listener: () => void) {
      settledListeners.add(listener);
      return () => {
        settledListeners.delete(listener);
      };
    },
  };
}

export const localReadMarks = createLocalReadMarks();

/** Shows each chat's local read mark over the server's unread flag. */
export function applyReadMarks<T extends { id: string; unread?: boolean }>(
  marks: ReadMarks,
  kind: InboxChatKind,
  chats: T[],
): T[] {
  if (marks.size === 0) return chats;
  return chats.map((chat) => {
    const mark = marks.get(unreadOverrideKey(kind, chat.id));
    return !mark || mark.unread === chat.unread ? chat : { ...chat, unread: mark.unread };
  });
}
