import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  cancelQueuedSteeringMessage,
  markQueuedMessages,
  queuedSteeringMessageIds,
} from "./queued-steering.js";

function message(id: string): ThreadMessage {
  return {
    id,
    threadId: "thread-1",
    seq: 1,
    role: "user",
    blocks: [{ kind: "text", text: "hi" }],
    createdAt: "2026-12-29T00:00:00.000Z",
  };
}

describe("queuedSteeringMessageIds", () => {
  it("skips querying when messageIds is empty", async () => {
    const findMany = vi.fn();
    const ids = await queuedSteeringMessageIds({ steeringMessage: { findMany } } as never, []);
    expect(ids.size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns only unclaimed unattached steering message IDs", async () => {
    const findMany = vi.fn().mockResolvedValue([{ messageId: "m2" }]);
    const ids = await queuedSteeringMessageIds({ steeringMessage: { findMany } } as never, [
      "m1",
      "m2",
    ]);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        messageId: { in: ["m1", "m2"] },
        claimedAt: null,
        runId: null,
      },
      select: { messageId: true },
    });
    expect([...ids]).toEqual(["m2"]);
  });
});

describe("markQueuedMessages", () => {
  it("marks only matching messages with queued: true", () => {
    const m1 = message("m1");
    const m2 = message("m2");
    const result = markQueuedMessages([m1, m2], new Set(["m2"]));
    expect(result[0]).toBe(m1);
    expect(result[0]?.queued).toBeUndefined();
    expect(result[1]).toEqual({ ...m2, queued: true });
  });
});

describe("cancelQueuedSteeringMessage", () => {
  const input = {
    messageId: "m1",
    threadId: "thread-1",
    spaceId: "space-1",
    userId: "user-1",
  };

  it("returns not_found when the steering row does not exist for the caller", async () => {
    const tx = {
      steeringMessage: {
        findFirst: vi.fn().mockResolvedValue(null),
        deleteMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    expect(await cancelQueuedSteeringMessage(prisma as never, input)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(tx.steeringMessage.deleteMany).not.toHaveBeenCalled();
  });

  it("returns already_claimed when a run has already claimed or attached the message", async () => {
    const tx = {
      steeringMessage: {
        findFirst: vi.fn().mockResolvedValue({
          id: "s1",
          claimedAt: new Date(),
          runId: "run-1",
        }),
        deleteMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    expect(await cancelQueuedSteeringMessage(prisma as never, input)).toEqual({
      ok: false,
      error: "already_claimed",
    });
    expect(tx.steeringMessage.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes an unclaimed unattached steering message belonging to the caller", async () => {
    const tx = {
      steeringMessage: {
        findFirst: vi.fn().mockResolvedValue({
          id: "s1",
          claimedAt: null,
          runId: null,
        }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    expect(await cancelQueuedSteeringMessage(prisma as never, input)).toEqual({
      ok: true,
      messageId: "m1",
    });
    expect(tx.steeringMessage.deleteMany).toHaveBeenCalledWith({
      where: { id: "s1", userId: "user-1", claimedAt: null, runId: null },
    });
  });
});
