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
 * message the chat stays unread until the refreshed transcript is rendered and
 * acknowledged again. The decision is pure so the ordering is unit-testable
 * without PostgreSQL; the transaction wrapper persists the result.
 */

export interface ReadAdvanceState {
  unread: boolean;
  woke: boolean;
  lastReadSeq: number;
}

export interface ResolveReadAdvanceArgs {
  /** `threads.nextMessageSeq - 1`, the newest sequence on the server. */
  latestSeq: number;
  /** The reader's current row, or null when they have no read state. */
  read: ReadAdvanceState | null | undefined;
  /** Highest message sequence the client has rendered. Omit to read to latest. */
  displayedSeq?: number;
}

export interface ReadAdvance {
  /** True when there is no row to update or the call changes nothing. */
  noop: boolean;
  /** Sequence to persist as `lastReadSeq` (never moves backwards). */
  seq: number;
  /** Whether the unread flag should be cleared. */
  clearUnread: boolean;
  /** Whether the acknowledgement covered every message up to `latestSeq`. */
  caughtUp: boolean;
  /** Value returned as `unreadAfterSeq` for the New divider, or null. */
  unreadAfterSeq: number | null;
}

export function resolveMarkReadAdvance(args: ResolveReadAdvanceArgs): ReadAdvance {
  const { latestSeq, read, displayedSeq } = args;
  if (!read) {
    return { noop: true, seq: 0, clearUnread: false, caughtUp: true, unreadAfterSeq: null };
  }

  // A client cap is an upper bound, never a request to acknowledge beyond the
  // server's newest message. A non-integer/negative value is ignored rather than
  // clamping into a weird state; the contract validates positive ints anyway.
  const cap =
    typeof displayedSeq === "number" && Number.isFinite(displayedSeq) && displayedSeq >= 0
      ? Math.min(Math.floor(displayedSeq), latestSeq)
      : latestSeq;
  // Another device/tab may already have advanced the cursor; never roll it back.
  const seq = Math.max(read.lastReadSeq, cap);
  const caughtUp = seq >= latestSeq;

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

  // When the cap leaves newer messages unseen, keep the unread flag set. Only a
  // full acknowledgement clears it. A snooze wake is still ended by the visit.
  const clearUnread = caughtUp;
  // The divider anchors at the sequence read before this visit while a gap existed.
  const unreadAfterSeq = read.unread && read.lastReadSeq < latestSeq ? read.lastReadSeq : null;

  // Nothing changes if the cursor is unchanged, the flag stays, and no snooze wakes.
  const noop = seq === read.lastReadSeq && !clearUnread && !read.woke;

  return { noop, seq, clearUnread, caughtUp, unreadAfterSeq };
}
