import { describe, expect, it } from "vitest";
import { recallAttendance } from "./recall-meeting.js";

const at = (relative: number) => ({ relative });
const person = (id: number, name: string) => ({ id, name, is_host: false });
const join = (id: number, seconds: number) => ({
  action: "join",
  participant: { id },
  timestamp: at(seconds),
});
const leave = (id: number, seconds: number) => ({
  action: "leave",
  participant: { id },
  timestamp: at(seconds),
});

describe("recall attendance", () => {
  it("marks a list incomplete when someone's stays were cut at the cap", () => {
    const events = Array.from({ length: 101 }, (_, index) => [
      join(1, index * 10),
      leave(1, index * 10 + 5),
    ]).flat();
    const result = recallAttendance([person(1, "Busy Person")], events);
    expect(result.attendees[0]?.intervals).toHaveLength(100);
    expect(result.complete).toBe(false);
  });

  it("marks a list incomplete when an event names someone missing from the roster", () => {
    const result = recallAttendance([person(1, "Alex")], [join(1, 0), join(2, 5)]);
    expect(result).toEqual({
      attendees: [{ name: "Alex", intervals: [{ joinedMs: 0 }] }],
      complete: false,
    });
  });

  it("drops only the bot's seat when a person shares its name", () => {
    const result = recallAttendance(
      [person(1, "Atlas · Rakazo"), person(2, "Atlas · Rakazo"), person(3, "Sam")],
      [join(1, 0), join(3, 1), join(2, 30)],
      "Atlas · Rakazo",
    );
    expect(result.attendees).toEqual([
      { name: "Sam", intervals: [{ joinedMs: 1_000 }] },
      { name: "Atlas · Rakazo", intervals: [{ joinedMs: 30_000 }] },
    ]);
  });

  it("marks a list incomplete when the provider never said when someone was in the call", () => {
    const result = recallAttendance([person(1, "Alex"), person(2, "Sam")], [join(1, 0)]);
    expect(result.attendees.find(({ name }) => name === "Sam")?.intervals).toEqual([]);
    expect(result.complete).toBe(false);
  });

  it("starts a stay at the recording's start only for someone's first event", () => {
    const result = recallAttendance([person(1, "Alex")], [leave(1, 60), leave(1, 90)]);
    expect(result.attendees[0]?.intervals).toEqual([{ joinedMs: 0, leftMs: 60_000 }]);
  });
});
