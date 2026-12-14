import { describe, expect, it } from "vitest";
import { threadSendInput } from "./thread-send.js";

describe("threads.send input bounds", () => {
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
