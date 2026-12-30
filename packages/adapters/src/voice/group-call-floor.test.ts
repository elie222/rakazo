import { describe, expect, it } from "vitest";
import type { GroupCallParticipant } from "./group-call-floor.js";
import { formatGroupCallTranscriptLine, selectGroupCallSpeaker } from "./group-call-floor.js";

const participants: GroupCallParticipant[] = [
  { botId: "b1", name: "Planner" },
  { botId: "b2", name: "Coder" },
  { botId: "b3", name: "Reviewer" },
];

describe("selectGroupCallSpeaker", () => {
  it("returns null when no participants are active", () => {
    expect(selectGroupCallSpeaker({ participants: [] })).toBeNull();
  });

  it("prioritizes an explicitly addressed participant over the current speaker", () => {
    expect(
      selectGroupCallSpeaker({
        participants,
        lastSpeakerId: "b1",
        keepCurrentSpeaker: true,
        addressedBotIds: ["unknown", "b3"],
      }),
    ).toEqual({ botId: "b3", name: "Reviewer", reason: "addressed" });
  });

  it("keeps the current speaker when requested, or rotates round-robin", () => {
    expect(
      selectGroupCallSpeaker({
        participants,
        lastSpeakerId: "b2",
        keepCurrentSpeaker: true,
      }),
    ).toEqual({ botId: "b2", name: "Coder", reason: "current_speaker" });

    expect(
      selectGroupCallSpeaker({
        participants,
        lastSpeakerId: "b3",
        keepCurrentSpeaker: false,
      }),
    ).toEqual({ botId: "b1", name: "Planner", reason: "round_robin" });

    expect(selectGroupCallSpeaker({ participants })).toEqual({
      botId: "b1",
      name: "Planner",
      reason: "first_available",
    });
  });
});

describe("formatGroupCallTranscriptLine", () => {
  it("formats speaker and trimmed utterance cleanly", () => {
    expect(formatGroupCallTranscriptLine("  Coder ", "  Tests pass.\n")).toBe("Coder: Tests pass.");
    expect(formatGroupCallTranscriptLine("", "Hello")).toBe("Unknown: Hello");
  });
});
