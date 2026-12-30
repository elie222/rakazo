import { describe, expect, it, vi } from "vitest";
import {
  canManageSharedPrivateRoutine,
  deliverSharedPrivateRoutineResult,
  sharedPrivateRoutineRecipients,
} from "./shared-private-routine.js";

describe("canManageSharedPrivateRoutine", () => {
  it("allows only the routine owner or a Space owner", () => {
    expect(
      canManageSharedPrivateRoutine({
        actorUserId: "u-owner",
        routineOwnerId: "u-owner",
        isSpaceOwner: false,
      }),
    ).toBe(true);
    expect(
      canManageSharedPrivateRoutine({
        actorUserId: "u-admin",
        routineOwnerId: "u-owner",
        isSpaceOwner: true,
      }),
    ).toBe(true);
    expect(
      canManageSharedPrivateRoutine({
        actorUserId: "u-member",
        routineOwnerId: "u-owner",
        isSpaceOwner: false,
      }),
    ).toBe(false);
  });
});

describe("sharedPrivateRoutineRecipients", () => {
  it("deduplicates members and excludes the owner and muted users", () => {
    expect(
      sharedPrivateRoutineRecipients({
        memberUserIds: ["u-owner", "u-1", "u-2", "u-1", "u-muted", "   "],
        ownerUserId: "u-owner",
        mutedUserIds: new Set(["u-muted"]),
      }),
    ).toEqual(["u-1", "u-2"]);
  });
});

describe("deliverSharedPrivateRoutineResult", () => {
  it("delivers to each member thread and isolates per-member failures", async () => {
    const ensureMemberThread = vi.fn(async (userId: string) => `thread-${userId}`);
    const postToThread = vi.fn(async (threadId: string) => {
      if (threadId === "thread-u-2") throw new Error("thread locked");
    });

    const result = await deliverSharedPrivateRoutineResult({
      recipients: ["u-1", "u-2", "u-3"],
      ensureMemberThread,
      postToThread,
    });

    expect(result).toEqual({
      delivered: ["u-1", "u-3"],
      failed: [{ userId: "u-2", error: "thread locked" }],
    });
    expect(ensureMemberThread).toHaveBeenCalledTimes(3);
    expect(postToThread).toHaveBeenCalledTimes(3);
  });
});
