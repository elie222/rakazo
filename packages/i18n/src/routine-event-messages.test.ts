import { describe, expect, it } from "vitest";
import { englishRoutineEventMessage } from "./routine-event-messages.js";

describe("englishRoutineEventMessage", () => {
  it("preserves prototype-key placeholders when not own properties of values", () => {
    expect(
      englishRoutineEventMessage({
        id: "test",
        message: "{label} {toString} {constructor}",
        values: { label: "sender" },
      }),
    ).toBe("sender {toString} {constructor}");
  });
});
