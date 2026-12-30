import { describe, expect, it } from "vitest";
import {
  boundReplicaMessages,
  pruneReplicaThreads,
  REPLICA_MAX_CURSOR_GAP,
  replicaKey,
  shouldAcceptReplicaWrite,
  shouldRefetchFromCursor,
} from "./replica-policy.js";

describe("web replica policy helpers", () => {
  it("builds user- and Space-scoped keys and rejects stale cross-scope writes", () => {
    expect(replicaKey({ userId: "u1", spaceId: "s1" })).toBe("u1:s1");
    expect(replicaKey({ userId: "u1", spaceId: "s1", threadId: "t1" })).toBe("u1:s1:t1");

    expect(
      shouldAcceptReplicaWrite({
        requestUserId: "u1",
        requestSpaceId: "s1",
        activeUserId: "u1",
        activeSpaceId: "s1",
      }),
    ).toBe(true);
    expect(
      shouldAcceptReplicaWrite({
        requestUserId: "u1",
        requestSpaceId: "s1",
        activeUserId: "u1",
        activeSpaceId: "s2",
      }),
    ).toBe(false);
    expect(
      shouldAcceptReplicaWrite({
        requestUserId: "u1",
        requestSpaceId: "s1",
        activeUserId: null,
        activeSpaceId: "s1",
      }),
    ).toBe(false);
  });

  it("refetches when thread differs, server cursor is behind, or gap exceeds threshold", () => {
    expect(
      shouldRefetchFromCursor({
        replicaThreadId: "t1",
        serverThreadId: "t1",
        replicaCursor: 100,
        serverCursor: 100 + REPLICA_MAX_CURSOR_GAP,
      }),
    ).toBe(false);
    expect(
      shouldRefetchFromCursor({
        replicaThreadId: "t1",
        serverThreadId: "t1",
        replicaCursor: 100,
        serverCursor: 100 + REPLICA_MAX_CURSOR_GAP + 1,
      }),
    ).toBe(true);
    expect(
      shouldRefetchFromCursor({
        replicaThreadId: "t1",
        serverThreadId: "t2",
        replicaCursor: 100,
        serverCursor: 100,
      }),
    ).toBe(true);
    expect(
      shouldRefetchFromCursor({
        replicaThreadId: "t1",
        serverThreadId: "t1",
        replicaCursor: 200,
        serverCursor: 150,
      }),
    ).toBe(true);
  });

  it("prunes least-recently-used threads and bounds trailing messages", () => {
    const kept = pruneReplicaThreads(
      [
        { threadId: "old", updatedAt: 1 },
        { threadId: "new", updatedAt: 3 },
        { threadId: "mid", updatedAt: 2 },
      ],
      2,
    );
    expect(kept.map((item) => item.threadId)).toEqual(["new", "mid"]);
    expect(boundReplicaMessages([1, 2, 3, 4], 2)).toEqual([3, 4]);
    expect(boundReplicaMessages([1, 2], 0)).toEqual([]);
  });
});
