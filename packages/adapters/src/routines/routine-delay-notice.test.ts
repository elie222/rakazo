import { ROUTINE_SCHEDULE_DELAY_GRACE_MS } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { notifyDelayedRoutines } from "./routine-delay-notice.js";

describe("notifyDelayedRoutines", () => {
  it("alerts once per overdue episode, recovers when cleared, and tolerates push errors", async () => {
    const base = Date.parse("2026-10-26T09:00:00Z");
    const overdue = new Date(base - ROUTINE_SCHEDULE_DELAY_GRACE_MS - 120_000);
    let now = base;
    let rows = [
      {
        id: "routine-1",
        name: "Morning brief",
        active: true,
        nextRunAt: overdue,
        userId: "user-1",
        spaceId: "space-1",
        botId: "bot-1",
        threadId: "thread-1",
        memberUserId: null,
      },
    ];

    const prisma = {
      routine: {
        findMany: vi.fn().mockImplementation(async () => rows),
      },
    };
    const publishChatAlert = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockRejectedValue(new Error("push offline"));

    const sweep = notifyDelayedRoutines({
      prisma: prisma as never,
      events: { publishChatAlert },
      notifications: {
        describe: () => ({ id: "fake", label: "Fake", capabilities: {} }),
        send,
      } as never,
      now: () => now,
    });

    await sweep();
    expect(publishChatAlert).toHaveBeenCalledTimes(1);
    expect(publishChatAlert).toHaveBeenCalledWith("user-1", {
      kind: "failure",
      title: "Routine schedule delayed",
      body: 'Routine "Morning brief" is overdue by 7 min.',
      spaceId: "space-1",
      botId: "bot-1",
      threadId: "thread-1",
    });
    expect(send).toHaveBeenCalledTimes(1);

    // Same overdue episode does not alert twice.
    now += 60_000;
    await sweep();
    expect(publishChatAlert).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);

    // Recovery clears episode state.
    rows = [];
    now += 60_000;
    await sweep();
    expect(publishChatAlert).toHaveBeenCalledTimes(1);
  });
});
