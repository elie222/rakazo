import { describe, expect, it } from "vitest";
import { VoiceTranscript } from "./voice-conversation.js";

describe("voice transcript", () => {
  it("deduplicates provider events and preserves fragment spacing and timing", () => {
    const transcript = new VoiceTranscript();
    const first = {
      type: "transcript" as const,
      id: "1",
      role: "user" as const,
      text: "Hello",
      startMs: 0,
      endMs: 10,
    };
    transcript.append(first);
    transcript.append(first);
    transcript.append({ ...first, id: "2", text: " there", startMs: 10, endMs: 20 });
    expect(transcript.entries()).toEqual([
      { role: "user", text: "Hello there", startMs: 0, endMs: 20 },
    ]);
    expect(transcript.takeRequest(40)).toBe("Hello there");
    expect(transcript.takeRequest(40)).toBe("");
  });
  it("keeps overlapping speakers separate and does not submit assistant speech", () => {
    const transcript = new VoiceTranscript();
    transcript.append({
      type: "transcript",
      id: "1",
      role: "user",
      text: "Look up",
      startMs: 0,
      endMs: 20,
    });
    transcript.append({
      type: "transcript",
      id: "2",
      role: "bot",
      text: "Sure",
      startMs: 10,
      endMs: 30,
    });
    transcript.append({
      type: "transcript",
      id: "3",
      role: "user",
      text: " trains",
      startMs: 20,
      endMs: 40,
    });
    expect(transcript.takeRequest(40)).toBe("Look up trains");
    expect(transcript.entries().map((row) => row.role)).toEqual(["user", "bot", "user"]);
  });
});

it("binds a delegation to its timeline offset when a later correction already arrived", () => {
  const transcript = new VoiceTranscript();
  for (const [id, text, endMs] of [
    ["a", "Book Monday", 90],
    ["b", "Tuesday instead", 130],
  ] as const) {
    transcript.append({ type: "transcript", role: "user", id, text, startMs: endMs - 20, endMs });
  }
  expect(transcript.takeRequest(100)).toBe("Book Monday");
  expect(transcript.takeRequest(100)).toBe("");
  expect(transcript.takeRequest(150)).toBe("Tuesday instead");
});

it("keeps a quick reply after the bot's question in the transcript", () => {
  const transcript = new VoiceTranscript();
  for (const [id, role, text, startMs, endMs] of [
    ["a", "user", "Find trains.", 0, 30],
    ["b", "bot", "What day?", 40, 80],
    ["c", "user", "Tomorrow.", 85, 110],
  ] as const)
    transcript.append({ type: "transcript", id, role, text, startMs, endMs });
  expect(transcript.entries().map((row) => row.text)).toEqual([
    "Find trains.",
    "What day?",
    "Tomorrow.",
  ]);
});

it("recognizes a standalone Stop after undelegated small talk", () => {
  const transcript = new VoiceTranscript();
  for (const [id, role, text, startMs, endMs] of [
    ["a", "user", "How are you?", 0, 30],
    ["b", "bot", "Doing well.", 40, 80],
    ["c", "user", "Stop.", 85, 110],
    ["d", "user", "Next request", 2000, 2040],
  ] as const)
    transcript.append({ type: "transcript", id, role, text, startMs, endMs });
  expect(transcript.takeRequest(120)).toBe("Stop.");
  expect(transcript.takeRequest(2040)).toBe("Next request");
});
