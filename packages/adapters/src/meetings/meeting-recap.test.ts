import { describe, expect, it, vi } from "vitest";
import { emitMeetingTranscriptReadyEvent } from "./meeting-recap.js";

const session = {
  id: "meeting-1",
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  platform: "google_meet",
};
const artifact = { id: "art-1", name: "Meeting transcript 2027-01-01 12 00 UTC.txt" };

describe("emitMeetingTranscriptReadyEvent", () => {
  it("fast-paths with a single subscriber check when no routine subscribes to events", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const findMany = vi.fn();
    const prisma = { routine: { findFirst, findMany } };

    await emitMeetingTranscriptReadyEvent(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      session,
      artifact,
      "Atlas",
    );

    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("checks event-subscribed routines for meeting.transcript.ready when a subscriber exists", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "r-1" });
    const findMany = vi.fn().mockResolvedValue([]);
    const spaceFindUnique = vi.fn().mockResolvedValue({ pausedAt: null });
    const prisma = {
      routine: { findFirst, findMany },
      space: { findUnique: spaceFindUnique },
    };

    await emitMeetingTranscriptReadyEvent(
      { prisma: prisma as never, jobs: {} as never, events: {} as never },
      session,
      artifact,
      "Atlas",
    );

    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
