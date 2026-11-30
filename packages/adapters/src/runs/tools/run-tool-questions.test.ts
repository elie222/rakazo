import { describe, expect, it } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import { toolAskFor } from "./run-tool-questions.js";

function context(
  run: { trigger: string; userId: string },
  source:
    | { ownerStartedRun: boolean; messagingChannelRun: boolean; requestPassedOn?: boolean }
    | undefined,
) {
  return { run, bot: { userId: "user-1" }, source } as unknown as RunContext;
}

describe("toolAskFor", () => {
  it("asks the person in a run they started in the app", () => {
    const ctx = context(
      { trigger: "user", userId: "user-1" },
      { ownerStartedRun: true, messagingChannelRun: false },
    );
    expect(toolAskFor(ctx)).toBeTypeOf("function");
  });

  it("asks the person whose request another of their bots passed on", () => {
    const ctx = context(
      { trigger: "bot_message", userId: "user-1" },
      { ownerStartedRun: false, messagingChannelRun: false, requestPassedOn: true },
    );
    expect(toolAskFor(ctx)).toBeTypeOf("function");
  });

  // requestPassedOnByOwner (bot-message-origin.test.ts) decides these from stored links: the
  // receiving run keeps the owner as its user in every one of them.
  it.each([
    "a routine run",
    "a webhook run",
    "a chat-app channel run",
    "an approved bot of someone else",
  ])("has nobody to ask in a bot message run handed off from %s", (_origin) => {
    const ctx = context(
      { trigger: "bot_message", userId: "user-1" },
      { ownerStartedRun: false, messagingChannelRun: false, requestPassedOn: false },
    );
    expect(toolAskFor(ctx)).toBeUndefined();
  });

  it("has nobody to ask in a bot message run of someone else's bot", () => {
    const ctx = context(
      { trigger: "bot_message", userId: "user-2" },
      { ownerStartedRun: false, messagingChannelRun: false, requestPassedOn: false },
    );
    expect(toolAskFor(ctx)).toBeUndefined();
  });

  it("has nobody to ask in routines, messaging channels or without a source", () => {
    const quiet = { ownerStartedRun: false, messagingChannelRun: false };
    expect(toolAskFor(context({ trigger: "routine", userId: "user-1" }, quiet))).toBeUndefined();
    expect(
      toolAskFor(
        context(
          { trigger: "bot_message", userId: "user-1" },
          { ownerStartedRun: false, messagingChannelRun: true, requestPassedOn: true },
        ),
      ),
    ).toBeUndefined();
    expect(
      toolAskFor(context({ trigger: "bot_message", userId: "user-1" }, undefined)),
    ).toBeUndefined();
  });
});
