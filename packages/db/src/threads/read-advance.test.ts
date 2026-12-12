import { describe, expect, it } from "vitest";
import { resolveMarkReadAdvance } from "./read-advance.js";

const row = (over: Partial<{ unread: boolean; woke: boolean; lastReadSeq: number }> = {}) => ({
  unread: true,
  woke: false,
  lastReadSeq: 10,
  ...over,
});

describe("resolveMarkReadAdvance", () => {
  it("caps the cursor at the displayed sequence and keeps the chat unread when newer messages exist", () => {
    // #8449: cached transcript ends at 10, server already has 11, markRead wins.
    const decision = resolveMarkReadAdvance({ latestSeq: 11, read: row(), displayedSeq: 10 });
    expect(decision.noop).toBe(true);
    expect(decision.seq).toBe(10);
    expect(decision.caughtUp).toBe(false);
    expect(decision.clearUnread).toBe(false);
    expect(decision.unreadAfterSeq).toBe(10);
  });

  it("advances to a displayed sequence behind the latest while retaining unread", () => {
    const decision = resolveMarkReadAdvance({
      latestSeq: 11,
      read: row({ lastReadSeq: 5 }),
      displayedSeq: 10,
    });
    expect(decision.noop).toBe(false);
    expect(decision.seq).toBe(10);
    expect(decision.caughtUp).toBe(false);
    expect(decision.clearUnread).toBe(false);
    expect(decision.unreadAfterSeq).toBe(5);
  });

  it("clears unread and reaches the latest when the client displayed through the latest", () => {
    const decision = resolveMarkReadAdvance({ latestSeq: 11, read: row(), displayedSeq: 11 });
    expect(decision.noop).toBe(false);
    expect(decision.seq).toBe(11);
    expect(decision.caughtUp).toBe(true);
    expect(decision.clearUnread).toBe(true);
    expect(decision.unreadAfterSeq).toBe(10);
  });

  it("treats a missing cap as read-to-latest for web and legacy clients", () => {
    const decision = resolveMarkReadAdvance({ latestSeq: 11, read: row() });
    expect(decision).toMatchObject({ seq: 11, caughtUp: true, clearUnread: true, noop: false });
  });

  it("clamps an out-of-range cap to the latest sequence", () => {
    expect(resolveMarkReadAdvance({ latestSeq: 11, read: row(), displayedSeq: 999 })).toMatchObject(
      {
        seq: 11,
        clearUnread: true,
        caughtUp: true,
      },
    );
  });

  it("ignores a non-finite or negative cap", () => {
    for (const displayedSeq of [Number.NaN, -3, Number.POSITIVE_INFINITY]) {
      expect(resolveMarkReadAdvance({ latestSeq: 11, read: row(), displayedSeq })).toMatchObject({
        seq: 11,
        clearUnread: true,
      });
    }
  });

  it("never moves the cursor backwards when another device advanced it", () => {
    const decision = resolveMarkReadAdvance({
      latestSeq: 11,
      read: row({ lastReadSeq: 11 }),
      displayedSeq: 10,
    });
    expect(decision.seq).toBe(11);
    // The cap itself is behind the head, so a stale acknowledgement does not clear the flag.
    expect(decision.caughtUp).toBe(false);
    expect(decision.clearUnread).toBe(false);
  });

  it("keeps a manual mark-unread when a stale cached client acknowledges an older frontier (#8449 review)", () => {
    // Mark as unread from the chat list leaves the cursor at the latest sequence but unread=true.
    const decision = resolveMarkReadAdvance({
      latestSeq: 11,
      read: row({ unread: true, lastReadSeq: 11 }),
      displayedSeq: 10,
    });
    expect(decision.seq).toBe(11);
    expect(decision.noop).toBe(true);
    expect(decision.clearUnread).toBe(false);
    expect(decision.unreadAfterSeq).toBeNull();

    // Once the refreshed transcript renders the latest, the full cap clears the manual mark.
    const caughtUp = resolveMarkReadAdvance({
      latestSeq: 11,
      read: row({ unread: true, lastReadSeq: 11 }),
      displayedSeq: 11,
    });
    expect(caughtUp.clearUnread).toBe(true);
    expect(caughtUp.noop).toBe(false);
  });

  it("returns noop/null for a reader without a row", () => {
    expect(resolveMarkReadAdvance({ latestSeq: 11, read: null })).toEqual({
      noop: true,
      seq: 0,
      clearUnread: false,
      caughtUp: true,
      unreadAfterSeq: null,
    });
  });

  it("preserves the original fast path for a non-unread reader already at latest", () => {
    const decision = resolveMarkReadAdvance({
      latestSeq: 11,
      read: row({ unread: false, lastReadSeq: 11 }),
      displayedSeq: 11,
    });
    expect(decision.noop).toBe(true);
    expect(decision.unreadAfterSeq).toBeNull();
  });

  it("does not noop when a snooze woke even if the cursor is unchanged, so snooze clears", () => {
    const decision = resolveMarkReadAdvance({
      latestSeq: 11,
      read: row({ woke: true, unread: false, lastReadSeq: 10 }),
      displayedSeq: 10,
    });
    expect(decision.noop).toBe(false);
    expect(decision.seq).toBe(10);
    expect(decision.clearUnread).toBe(false);
  });
});
