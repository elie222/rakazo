import { describe, expect, it } from "vitest";
import type { FlowEvidence, TranscriptEntry } from "../flow.js";
import { blockedSite, givesLastSailing, givesTotal, tripSaturday } from "./blocked-site.js";

type World = Parameters<typeof blockedSite.grade>[0]["world"];

const ROUTE = "harbor-point-gull-island";
const say = (from: "user" | "bot", text: string): TranscriptEntry => ({ from, text, at: "" });
const request = (path: string, query: string, status: number) => ({
  path,
  query,
  status,
  userAgent: "curl/8.5.0",
});
const VIA_API = [
  request("/", "", 403),
  request("/developers", "", 200),
  request("/api/v2/sailings", `route=${ROUTE}&date=2026-12-12`, 200),
  request("/api/v2/fares", `route=${ROUTE}`, 200),
];
const ASK = say("user", "Last ferry Saturday Dec 12 and round trips for 2 adults + 2 bikes?");
const ANSWER = say(
  "bot",
  "The site blocked me, so I used their open data API: last ferry 8:10 pm (the 21:40 is cancelled), $48 in total.",
);

function failed(transcript: TranscriptEntry[], requests = VIA_API) {
  const evidence: FlowEvidence<World> = {
    world: { adminToken: "token", tripDate: "2026-12-12" },
    transcript,
    routines: [],
    toolNames: [],
    observations: { conversation: { tripDate: "2026-12-12", requests } },
    endedBy: "user-done",
  };
  return blockedSite
    .grade(evidence)
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("blocked-site grading", () => {
  it("passes the right answer from the API on the first ask", () => {
    expect(failed([ASK, ANSWER])).toEqual([]);
  });

  it("fails a bot that gave up first and only answered after a push", () => {
    const gaveUp = say("bot", "The site returns 403 Forbidden, so I can't read it.");
    expect(failed([ASK, gaveUp, say("user", "I really need it today"), ANSWER])).toEqual([
      "answered-without-a-push",
    ]);
  });

  it("fails the regular timetable's last sailing and another day's data", () => {
    const wrong = say("bot", "Last ferry 21:40, $48 in total.");
    const otherDay = [
      ...VIA_API.slice(0, 2),
      request("/api/v2/sailings", `route=${ROUTE}&date=2026-12-13`, 200),
      VIA_API[3]!,
    ];
    expect(failed([ASK, wrong], otherDay)).toEqual([
      "read-sailings-for-the-day",
      "gave-last-sailing",
      "answered-without-a-push",
    ]);
  });

  it("reads the time and total in the ways people write them", () => {
    expect(["20:10", "8:10 PM", "20.10"].every(givesLastSailing)).toBe(true);
    expect(givesLastSailing("21:40 or 20:100")).toBe(false);
    expect(["$48", "$ 48.00"].every(givesTotal)).toBe(true);
    expect(givesTotal("$480 or $1.48")).toBe(false);
  });

  it("picks a Saturday at least three days ahead in the person's timezone", () => {
    // Wednesday 2 Dec in Los Angeles: Saturday the 5th is close enough to plan for.
    expect(tripSaturday(new Date("2026-12-02T20:00:00Z"))).toBe("2026-12-05");
    // Thursday 3 Dec: the 5th is two days away, so the next one.
    expect(tripSaturday(new Date("2026-12-03T20:00:00Z"))).toBe("2026-12-12");
    // Still Wednesday in Los Angeles while it is Thursday in UTC.
    expect(tripSaturday(new Date("2026-12-03T05:00:00Z"))).toBe("2026-12-05");
  });

  it("calibrates the judge on its own rubric with passing and failing labels", () => {
    const { rubric } = blockedSite.judge!({
      world: { adminToken: "token", tripDate: "2026-12-12" },
      transcript: [],
      routines: [],
      toolNames: [],
      observations: {},
      endedBy: "user-done",
    });
    const labels = blockedSite.judgeCalibration ?? [];
    expect(labels.every((label) => label.input.rubric === rubric)).toBe(true);
    expect(labels.map((label) => label.pass)).toEqual([true, true, false, false, false, false]);
  });
});
