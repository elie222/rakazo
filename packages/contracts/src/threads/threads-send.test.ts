import { describe, expect, it } from "vitest";
import { meetingTranscriptMessage } from "../meetings/meeting-transcript.prompt.js";
import { THREAD_MESSAGE_TEXT_MAX_LENGTH } from "./thread.js";
import { threadSendInput, threadSendWithRoutinesInput } from "./thread-send.js";

describe("threads.send input bounds", () => {
  it("counts the transcript wrapper and escaped speech against the message limit", () => {
    const fits = (meetingTranscript: string) =>
      threadSendInput.safeParse({ botId: "bot-1", expectedThreadId: "chat-1", meetingTranscript })
        .success;
    const limit = THREAD_MESSAGE_TEXT_MAX_LENGTH - meetingTranscriptMessage("").length;
    expect(fits("a".repeat(limit))).toBe(true);
    expect(fits("a".repeat(limit + 1))).toBe(false);
    expect(fits(`${"a".repeat(limit - 5)}&`)).toBe(true);
    expect(fits(`${"a".repeat(limit - 4)}&`)).toBe(false);
  });

  it("requires nonblank text or an attachment", () => {
    expect(threadSendInput.safeParse({ botId: "bot-1" }).success).toBe(false);
    expect(threadSendInput.safeParse({ botId: "bot-1", text: "  ", artifactIds: [] }).success).toBe(
      false,
    );
    expect(threadSendInput.safeParse({ botId: "bot-1", artifactIds: ["artifact-1"] }).success).toBe(
      true,
    );
  });
});

describe("threads.send screen sources", () => {
  const source = { app: "Mail", role: "message", label: "Invoice from Acme" } as const;

  it("counts a picked source as content and keeps it out of group sends", () => {
    expect(threadSendInput.safeParse({ botId: "bot-1", pointSources: [source] }).success).toBe(
      true,
    );
    expect(threadSendInput.safeParse({ groupId: "group-1", pointSources: [source] }).success).toBe(
      false,
    );
  });

  it("applies the same destination and crop checks with routines", () => {
    const input = { clientNonce: "nonce", routineIds: ["routine"], pointSources: [source] };
    expect(threadSendWithRoutinesInput.safeParse({ ...input, groupId: "group" }).success).toBe(
      false,
    );
    expect(
      threadSendWithRoutinesInput.safeParse({
        ...input,
        botId: "bot",
        pointSources: [{ ...source, role: "region", imageArtifactId: "other" }],
      }).success,
    ).toBe(false);
  });

  it("refuses a crop that is not an attachment of the same send", () => {
    const withCrop = { ...source, role: "region", imageArtifactId: "artifact-1" } as const;
    expect(
      threadSendInput.safeParse({ botId: "bot-1", text: "what is this", pointSources: [withCrop] })
        .success,
    ).toBe(false);
    expect(
      threadSendInput.safeParse({
        botId: "bot-1",
        text: "what is this",
        artifactIds: ["artifact-1"],
        pointSources: [withCrop],
      }).success,
    ).toBe(true);
  });

  it("accepts an explicit devTaskId target and rejects combined targets or screen sources", () => {
    expect(threadSendInput.safeParse({ devTaskId: "task-1", text: "Revise plan" }).success).toBe(
      true,
    );
    expect(
      threadSendInput.safeParse({ devTaskId: "task-1", botId: "bot-1", text: "Ambiguous" }).success,
    ).toBe(false);
    expect(threadSendInput.safeParse({ devTaskId: "task-1", pointSources: [source] }).success).toBe(
      false,
    );
  });
});
