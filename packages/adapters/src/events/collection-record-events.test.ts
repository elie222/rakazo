import { describe, expect, it, vi } from "vitest";
import { emitCollectionRecordChanges } from "./space-events.js";

const statusField = {
  id: "status",
  name: "Status",
  type: "select" as const,
  options: [
    { id: "todo", label: "To do" },
    { id: "doing", label: "In progress" },
  ],
};

function makeChange(
  previousStatus: string | null,
  nextStatus: string,
  memberUserId: string | null = null,
) {
  return {
    action: (previousStatus === null ? "created" : "updated") as "created" | "updated",
    collectionId: "col-1",
    collectionName: "Board",
    memberUserId,
    fields: [{ id: "title", name: "Title", type: "text" as const, primary: true }, statusField],
    previousValues: previousStatus === null ? null : { title: "Fix bug", status: previousStatus },
    record: {
      id: "rec-1",
      collectionId: "col-1",
      spaceId: "space-1",
      values: { title: "Fix bug", status: nextStatus },
      startsAt: null,
      endsAt: null,
      allDay: false,
      keys: [],
      createdByBotId: null,
      createdByUserId: "user-1",
      archivedAt: null,
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
  };
}

describe("emitCollectionRecordChanges", () => {
  it("fast-paths with a single subscriber check when no routine subscribes to events", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const findMany = vi.fn();
    const prisma = { routine: { findFirst, findMany } };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("todo", "doing")],
      { deliveryKey: "k1" },
    );

    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("checks event-subscribed routines for saved and moved topics when a select field changes", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "r-1" });
    const findMany = vi.fn().mockResolvedValue([]);
    const spaceFindUnique = vi.fn().mockResolvedValue({ pausedAt: null });
    const prisma = {
      routine: { findFirst, findMany },
      space: { findUnique: spaceFindUnique },
    };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("todo", "doing")],
      { deliveryKey: "k2" },
    );

    // One call for collection.record.saved and one for collection.record.moved
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("emits only saved (not moved) when select fields did not change", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "r-1" });
    const findMany = vi.fn().mockResolvedValue([]);
    const spaceFindUnique = vi.fn().mockResolvedValue({ pausedAt: null });
    const prisma = {
      routine: { findFirst, findMany },
      space: { findUnique: spaceFindUnique },
    };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("doing", "doing")],
      { deliveryKey: "k3" },
    );

    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("never broadcasts member-only collection changes to Space event routines", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "r-1" });
    const findMany = vi.fn();
    const prisma = { routine: { findFirst, findMany } };

    await emitCollectionRecordChanges(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      { spaceId: "space-1", botId: null, botName: "User", userId: "user-1" },
      [makeChange("todo", "doing", "member-1")],
      { deliveryKey: "k4" },
    );

    expect(findFirst).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });
});
