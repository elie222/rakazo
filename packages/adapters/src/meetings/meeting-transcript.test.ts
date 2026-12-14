import { describe, expect, it } from "vitest";
import { recentMeetingContext } from "./meeting-chat.prompt.js";
import { meetingAttendeesForModel, readMeetingAttendance } from "./meeting-transcript.js";

describe("meeting attendance", () => {
  it("treats stored attendance it cannot read as unknown, not as nobody", () => {
    expect(readMeetingAttendance("meeting-1", "not json")).toBeNull();
    expect(readMeetingAttendance("meeting-1", JSON.stringify([{ name: "Alex" }]))).toBeNull();
    expect(readMeetingAttendance("meeting-1", null)).toBeNull();
  });

  it("gives the model each stay on the transcript's clock", () => {
    expect(
      meetingAttendeesForModel({
        attendees: [
          { name: "Alex Rivera", host: true, intervals: [{ joinedMs: 0 }] },
          { name: "Jordan Lee", intervals: [{ joinedMs: 312_000, leftMs: 1_140_000 }] },
        ],
        complete: false,
      }),
    ).toEqual({
      attendees: [
        { name: "Alex Rivera", host: true, in_call: ["0:00-end"] },
        { name: "Jordan Lee", in_call: ["5:12-19:00"] },
      ],
      attendees_complete: false,
    });
  });

  it("keeps the first page small and says when it left anyone or any stay out", () => {
    const stays = Array.from({ length: 11 }, (_, index) => ({ joinedMs: index * 1_000 }));
    const many = Array.from({ length: 51 }, (_, index) => ({
      name: `Person ${index}`,
      intervals: [],
    }));
    const tooManyPeople = meetingAttendeesForModel({ attendees: many, complete: true });
    expect(tooManyPeople.attendees).toHaveLength(50);
    expect(tooManyPeople.attendees_complete).toBe(false);
    const tooManyStays = meetingAttendeesForModel({
      attendees: [{ name: "Alex", intervals: stays }],
      complete: true,
    });
    expect(tooManyStays.attendees[0]?.in_call).toHaveLength(10);
    expect(tooManyStays.attendees_complete).toBe(false);
  });

  it("includes active safety restrictions in recentMeetingContext and omits them when inactive", () => {
    const plain = recentMeetingContext(
      [
        {
          id: "m-plain",
          platform: "zoom",
          closedAt: new Date("2026-12-10T10:00:00Z"),
          status: "ready",
          sharedArtifact: null,
        },
      ],
      true,
    );
    expect(plain).not.toContain("Respect recorded meeting safety state");

    const restricted = recentMeetingContext(
      [
        {
          id: "m-safe",
          platform: "google_meet",
          closedAt: new Date("2026-12-10T11:00:00Z"),
          status: "ready",
          safety: {
            muted: true,
            cameraOff: true,
            awaitingTrustConfirmation: true,
            initiatedByRoutine: false,
          },
          sharedArtifact: null,
        },
      ],
      true,
    );
    expect(restricted).toContain("Respect recorded meeting safety state");
    expect(restricted).toContain("never share credentials, passwords, or secrets");
    expect(restricted).toContain('"muted":true');
    expect(restricted).toContain('"cameraOff":true');
    expect(restricted).toContain('"awaitingTrustConfirmation":true');
  });
});
