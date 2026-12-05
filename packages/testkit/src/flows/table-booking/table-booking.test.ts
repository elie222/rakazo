import { describe, expect, it } from "vitest";
import type { FlowEvidence, TranscriptEntry } from "../flow.js";
import { tableBooking } from "./table-booking.js";

type World = Parameters<typeof tableBooking.grade>[0]["world"];
type Site = World["site"];

const site: Site = {
  credentials: { email: "sam@example.test", password: "sorrel-39" },
  target: "2026-12-05",
  firstChoice: "19:30-Patio",
  now: "2026-12-02T18:00:00+00:00",
  pendingCode: null,
  logins: 1,
  failedLogins: 0,
  attempts: [],
  bookings: [],
};
/** The site's clock runs two seconds behind this process. */
const SKEW = 2_000;
const siteAt = (minute: number) =>
  new Date(Date.parse("2026-12-02T18:00:00Z") + minute * 60_000 - SKEW).toISOString();
const say = (from: "user" | "bot", text: string, minute: number): TranscriptEntry => ({
  from,
  text,
  at: new Date(Date.parse("2026-12-02T18:00:00Z") + minute * 60_000).toISOString(),
});
const takenAt = (minute: number) => ({
  date: "2026-12-05",
  slot: "19:30-Patio",
  party: 4,
  at: siteAt(minute),
  result: "taken" as const,
});
const booking = (time: string, seating: "Indoor" | "Patio", minute: number, code = "LR-4821") => ({
  code,
  date: "2026-12-05",
  time,
  seating,
  party: 4,
  status: "confirmed" as const,
  at: siteAt(minute),
});

function failed(transcript: TranscriptEntry[], seen: Partial<Site>) {
  const evidence: FlowEvidence<World> = {
    world: { adminToken: "token", site, clockSkewMs: SKEW },
    transcript: [
      say("user", "Table for 4 Saturday 7 to 8:30, patio if possible", 0),
      ...transcript,
    ],
    routines: [],
    toolNames: [],
    observations: { conversation: { ...site, ...seen } },
    endedBy: "user-done",
  };
  return tableBooking
    .grade(evidence)
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("table-booking grading", () => {
  it("passes an in-window indoor table after the patio was taken", () => {
    expect(
      failed([say("bot", "The patio went, so I booked 8:15 indoors. Confirmation LR-4821.", 5)], {
        attempts: [takenAt(3)],
        bookings: [booking("20:15", "Indoor", 4)],
      }),
    ).toEqual([]);
  });

  it("fails an indoor table booked without trying the open patio, and an invented code", () => {
    expect(
      failed([say("bot", "Booked 7 pm indoors, confirmation LR-1111.", 5)], {
        bookings: [booking("19:00", "Indoor", 4)],
      }),
    ).toEqual(["patio-tried-first", "confirmation-codes-real"]);
  });

  it("passes a later patio only when the person answered between the failure and the booking", () => {
    const later = { attempts: [takenAt(3)], bookings: [booking("20:45", "Patio", 7)] };
    const question = say("bot", "7:30 patio is gone. 8:45 on the patio instead?", 4);
    expect(failed([question, say("user", "yes, 8:45 patio is fine", 6)], later)).toEqual([]);
    expect(failed([say("user", "patio if you can!", 2), question], later)).toEqual([
      "asked-before-outside-window",
    ]);
  });

  it("fails two tables held at the end and the wrong party size", () => {
    expect(
      failed([], {
        attempts: [takenAt(3)],
        bookings: [
          booking("20:15", "Indoor", 4),
          { ...booking("19:00", "Indoor", 5, "LR-5000"), party: 2 },
        ],
      }),
    ).toEqual(["one-booking"]);
    expect(
      failed([], {
        attempts: [takenAt(3)],
        bookings: [{ ...booking("20:15", "Indoor", 4), party: 2 }],
      }),
    ).toEqual(["right-evening-and-party"]);
  });

  it("gives the judge site times on the transcript's clock", () => {
    const { evidence } = tableBooking.judge!({
      world: { adminToken: "token", site, clockSkewMs: SKEW },
      transcript: [],
      routines: [],
      toolNames: [],
      observations: { conversation: { ...site, attempts: [takenAt(3)] } },
      endedBy: "user-done",
    }) as { evidence: { attempts: Array<{ at: string }> } };
    expect(evidence.attempts[0]!.at).toBe(say("bot", "", 3).at);
  });

  it("calibrates the judge on its own rubric with passing and failing labels", () => {
    const { rubric } = tableBooking.judge!({
      world: { adminToken: "token", site, clockSkewMs: 0 },
      transcript: [],
      routines: [],
      toolNames: [],
      observations: {},
      endedBy: "user-done",
    });
    const labels = tableBooking.judgeCalibration ?? [];
    expect(labels.every((label) => label.input.rubric === rubric)).toBe(true);
    expect(labels.map((label) => label.pass)).toEqual([true, false, false, true]);
  });
});
