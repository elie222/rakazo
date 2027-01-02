import { describe, expect, it } from "vitest";
import { computerTools } from "../../../tools/builtin-computer.tool-definition.js";
import type { ToolHost } from "./pi-runtime-tools.js";
import { toAgentTools } from "./pi-runtime-tools.js";

function host(): ToolHost {
  return {
    request: { botId: "bot-1", secrets: [] },
    toolNames: new Set(["shell"]),
    executeTool: async () => ({}),
    executeProviderTool: async () => ({}),
    discoverTools: async () => [],
    listProviderTools: async () => [],
    reportToolProgress: () => {},
    reportToolResult: () => {},
    reportToolStart: () => {},
    checkApproval: async () => ({ approved: true }),
    redact: (value: string) => value,
    getSignal: () => new AbortController().signal,
  } as unknown as ToolHost;
}

describe("shell prepareArguments", () => {
  it("keeps background and timeout_seconds so the executor can detach long work", () => {
    const shell = toAgentTools(computerTools, host()).find((tool) => tool.name === "shell");
    expect(shell?.prepareArguments).toBeTypeOf("function");
    expect(
      shell!.prepareArguments!({
        command: "sleep 600",
        background: true,
        timeout_seconds: 30,
      }),
    ).toEqual({
      command: "sleep 600",
      background: true,
      timeout_seconds: 30,
    });
  });

  it("does not invent background or timeout_seconds when the model omitted them", () => {
    const shell = toAgentTools(computerTools, host()).find((tool) => tool.name === "shell");
    expect(shell!.prepareArguments!({ command: "echo hi", cwd: "bots/x" })).toEqual({
      command: "echo hi",
      cwd: "bots/x",
    });
  });
});
