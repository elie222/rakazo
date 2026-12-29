import { afterEach, describe, expect, it } from "vitest";
import {
  applyOptimisticUnread,
  beginOptimisticRead,
  clearOptimisticRead,
  isOptimisticallyRead,
  resetOptimisticUnread,
  settleOptimisticRead,
} from "./optimistic-unread";

afterEach(() => resetOptimisticUnread());

describe("optimistic-unread", () => {
  it("suppresses stale unread=true from roster refresh while markRead is in flight", () => {
    const token = beginOptimisticRead("bot:a");
    expect(isOptimisticallyRead("bot:a")).toBe(true);

    const incoming = [
      { id: "a", unread: true },
      { id: "b", unread: true },
    ];
    const filtered = applyOptimisticUnread("bot", incoming);
    expect(filtered).toEqual([
      { id: "a", unread: false },
      { id: "b", unread: true },
    ]);

    settleOptimisticRead("bot:a", token);
    expect(isOptimisticallyRead("bot:a")).toBe(false);
    expect(applyOptimisticUnread("bot", incoming)).toBe(incoming);
  });

  it("ignores older settle tokens after a newer optimistic read begins", () => {
    const first = beginOptimisticRead("group:g");
    const second = beginOptimisticRead("group:g");
    settleOptimisticRead("group:g", first);
    expect(isOptimisticallyRead("group:g")).toBe(true);
    settleOptimisticRead("group:g", second);
    expect(isOptimisticallyRead("group:g")).toBe(false);
  });

  it("allows manual markUnread to clear an active optimistic read immediately", () => {
    beginOptimisticRead("bot:a");
    clearOptimisticRead("bot:a");
    expect(isOptimisticallyRead("bot:a")).toBe(false);
    const incoming = [{ id: "a", unread: true }];
    expect(applyOptimisticUnread("bot", incoming)).toBe(incoming);
  });
});
