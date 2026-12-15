import { describe, expect, it } from "vitest";
import { appContract } from "../rpc/app-contract.js";
import { THREAD_MESSAGE_TEXT_MAX_LENGTH } from "./thread.js";

describe("core text input bounds", () => {
  const answer = appContract.threads.answer["~orpc"].inputSchema!;
  const followUp = appContract.threads.followUp["~orpc"].inputSchema!;
  const base = { botId: "bot-1", runId: "run-1", messageId: "message-1" };

  it("caps a waiting-card answer at the thread text bound", () => {
    expect(
      answer.safeParse({ ...base, answer: "x".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH) }).success,
    ).toBe(true);
    expect(
      answer.safeParse({ ...base, answer: "x".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH + 1) }).success,
    ).toBe(false);
  });

  it("caps follow-up text at the thread text bound", () => {
    expect(
      followUp.safeParse({ botId: "bot-1", text: "x".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH) })
        .success,
    ).toBe(true);
    expect(
      followUp.safeParse({ botId: "bot-1", text: "x".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH + 1) })
        .success,
    ).toBe(false);
  });
});
