import { describe, expect, it } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import { toolAskFor } from "./run-tool-questions.js";

describe("a tool's question in a chat-app run", () => {
  it("is declined without a card when the chat app cannot show it with buttons", async () => {
    const ask = toolAskFor({
      // No database: nothing is written for a question that is not asked.
      deps: {},
      run: { id: "run-1", trigger: "messaging" },
      source: { ownerStartedRun: true, messagingChannelRun: false },
    } as unknown as RunContext)!;
    expect(
      await ask(
        { source: "Clips", message: "Go ahead?", fields: [] },
        new AbortController().signal,
      ),
    ).toEqual({ action: "decline" });
  });
});
