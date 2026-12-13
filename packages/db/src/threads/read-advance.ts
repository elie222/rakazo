/**
 * Pure decision for `threads/markRead`.
 *
 * The server traditionally advanced the reader's cursor to the thread's latest
 * sequence regardless of what the client had actually rendered. A cached
 * transcript could therefore be acknowledged past the message the user was
 * looking at (the mobile read race in elie222/rakazo#8449): `markRead` won
 * against the transcript refresh and the unseen reply was marked read.
 *
 * The client may report the highest sequence it has displayed (`displayedSeq`).
 * The cursor is then capped at that sequence; when the cap is behind the latest
 * sequence the chat stays unread until the refreshed transcript is rendered and
 * acknowledged again. The decision is pure so the ordering is unit-testable
 * without PostgreSQL; the transaction wrapper persists the result.
 */

interface ReadAdvanceState {
  unread: boolean;
  woke: boolean;
  lastReadSeq: number;
}

interface ResolveReadAdvanceArgs {
  /** `threads.nextMessageSeq - 1`, the newest sequence on the server. */
  latestSeq: number;
  /** The reader's current row, or null when they have no read state. */
  read: ReadAdvanceState | null | undefined;
  /** Highest message sequence the client rendered. Omit to read to latest. */
  displayedSeq?: number;
}

interface ReadAdvance {
  /** True when there is no row to update or the call changes nothing. */
  noop: boolean;
  /** Sequence to persist as `lastReadSeq` (never moves backwards). */
  seq: number;
  /** Whether the unread flag should be cleared. */
  clearUnread: boolean;
  /** Whether the cap covered the newest sequence. */
  caughtUp: boolean;
  /** Value returned as `unreadAfterSeq` for the New divider, or null. */
  unreadAfterSeq: number | null;
}

const EMPTY_ADVANCE: ReadAdvance = {
  noop: true,
  seq: 0,
  clearUnread: false,
  caughtUp: true,
  unreadAfterSeq: null,
};

export function resolveMarkReadAdvance(args: ResolveReadAdvanceArgs): ReadAdvance {
  const { latestSeq, read, displayedSeq } = args;
  if (!read) return EMPTY_ADVANCE;

  // A client cap is an upper bound, never a request to acknowledge beyond the
  // server's newest message. A non-integer/negative value is ignored rather
  // than clamping into a weird state; the contract validates positive ints anyway.
  const hasCap =
    typeof displayedSeq === "number" && Number.isFinite(displayedSeq) && displayedSeq >= 0;
  const cap = hasCap ? Math.min(Math.floor(displayedSeq), latestSeq) : latestSeq;
  // Another device/tab may already have advanced the cursor (a manual mark-unread from the chat
  // list also leaves it at the latest sequence); never roll it back.
  const seq = Math.max(read.lastReadSeq, cap);

  // Mirror the original fast path: a non-unread, non-woken reader already at the
  // latest sequence has nothing to do.
  const alreadyCurrent = !read.unread && !read.woke && read.lastReadSeq >= latestSeq;
  if (alreadyCurrent) {
    return {
      noop: true,
      seq: read.lastReadSeq,
      clearUnread: false,
      caughtUp: true,
      unreadAfterSeq: null,
    };
  }

  // Clear unread only once the client's cap itself reaches the latest sequence. The cap, not
  // max(stored cursor, cap), decides this: a manual mark-unread leaves the cursor at the latest
  // sequence, and a stale cached client acknowledging an older frontier must not erase that mark.
  const caughtUp = cap >= latestSeq;
  const clearUnread = caughtUp;
  // The divider anchors at the sequence read before this visit while a gap existed.
  const unreadAfterSeq = read.unread && read.lastReadSeq < latestSeq ? read.lastReadSeq : null;

  // Nothing changes if the cursor is unchanged, the flag stays, and no snooze wakes.
  const noop = seq === read.lastReadSeq && !clearUnread && !read.woke;

  return { noop, seq, clearUnread, caughtUp, unreadAfterSeq };
}
