import type { ActionApprovalRule } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { callAppTool } from "./app-tool-call.js";

const CARD = {
  kind: "app",
  artifactId: "artifact-1",
  server: "Demo",
  tool: "quote",
  toolArguments: {},
  toolResult: { content: [] },
  serverId: "server-1",
};
/** Another card in the same message, from another server. */
const OTHER_CARD = { ...CARD, artifactId: "artifact-0", serverId: "server-0" };

function setup(
  options: {
    runUserId?: string;
    card?: Record<string, unknown>;
    followUp?: (input: Record<string, unknown>) => Promise<unknown>;
  } = {},
) {
  const calls: Array<{ call: unknown; context: { userId: string; botId?: string } }> = [];
  const blockedAnswers: boolean[] = [];
  let rules: ActionApprovalRule[] = [];
  const deps = {
    prisma: {
      message: {
        findFirst: async ({ where }: { where: { id: string; threadId: string } }) =>
          where.id === "message-1" && where.threadId === "thread-1"
            ? {
                id: "message-1",
                blocks: [OTHER_CARD, options.card ?? CARD],
                botId: "bot-1",
                runId: "run-1",
              }
            : null,
      },
      run: { findFirst: async () => ({ userId: options.runUserId ?? "u1" }) },
    },
    mcp: {
      callAppTool: async (
        call: unknown,
        context: { userId: string; botId?: string },
        blocked: (name: string, readOnly: boolean | undefined) => Promise<boolean>,
      ) => {
        calls.push({ call, context });
        blockedAnswers.push(await blocked("mcp__demo__approve", false));
        return { content: [{ type: "text", text: "done" }] };
      },
    },
    rules: async () => rules,
    followUp: options.followUp,
  };
  const call = (name = "approve") =>
    callAppTool(
      deps as never,
      { spaceId: "w1", userId: "u1" },
      {
        threadId: "thread-1",
        messageId: "message-1",
        artifactId: "artifact-1",
        name,
        arguments: { token: "t" },
        gesture: false,
      },
    );
  return {
    call,
    calls,
    blockedAnswers,
    setRules: (next: ActionApprovalRule[]) => {
      rules = next;
    },
  };
}

describe("app card tool calls", () => {
  it("calls the calling card's own server as the run's user, with their Block rules", async () => {
    const { call, calls, blockedAnswers, setRules } = setup();
    await expect(call()).resolves.toEqual({ content: [{ type: "text", text: "done" }] });
    expect(calls[0]).toMatchObject({
      call: { serverId: "server-1", toolName: "approve", args: { token: "t" }, gesture: false },
      context: { userId: "u1", botId: "bot-1", spaceId: "w1" },
    });
    setRules([{ effect: "deny", matchKind: "tool", matchValue: "mcp__demo__approve" }]);
    await call();
    expect(blockedAnswers).toEqual([false, true]);
  });

  it.each([
    ["someone other than the run's user", { runUserId: "u2" }],
    ["a card that may not call its server", { card: { ...CARD, serverId: undefined } }],
  ])("refuses %s", async (_case, options) => {
    const { call, calls } = setup(options);
    await expect(call()).rejects.toMatchObject({ name: "McpAppToolRefusedError" });
    expect(calls).toEqual([]);
  });

  it("starts the bot's follow-up of the call, and answers even when it cannot start", async () => {
    const started: Array<Record<string, unknown>> = [];
    const { call } = setup({ followUp: async (input) => started.push(input) });
    await call();
    expect(started[0]).toMatchObject({
      spaceId: "w1",
      userId: "u1",
      threadId: "thread-1",
      messageId: "message-1",
      artifactId: "artifact-1",
      tool: "approve",
      readOnly: false,
      result: { content: [{ type: "text", text: "done" }] },
    });
    expect(started[0]?.actionId).toEqual(expect.any(String));

    const failing = setup({ followUp: async () => Promise.reject(new Error("db down")) });
    await expect(failing.call()).resolves.toEqual({ content: [{ type: "text", text: "done" }] });
  });
});
