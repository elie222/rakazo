import type { AgentTool } from "@earendil-works/pi-agent-core";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { providerToolCallId } from "../../../runs/turn/tool-call-ids.js";
import { USE_TOOL } from "../../../tools/builtin.tool-definition.js";
import { unavailableToolReason } from "../../../tools/builtin-tool-bridge.js";
import type { ToolHost } from "./pi-runtime-tools.js";

/**
 * The tool a call runs: its own, or the one a use_tool call names. A saved turn records a call
 * to a deferred tool, such as one on the owner's screen, as a use_tool call.
 */
export function callTarget(call: { name: string; arguments?: unknown }): string {
  const wrapper =
    call.name === USE_TOOL && call.arguments && typeof call.arguments === "object"
      ? (call.arguments as { name?: unknown })
      : undefined;
  return typeof wrapper?.name === "string" ? wrapper.name : call.name;
}

// Whether each use_tool tool can run a call to a given tool, as its execute decides.
const runsNamedTool = new WeakMap<AgentTool, (name: string) => boolean>();

/** Whether a use_tool tool can run a call to the tool `name` names. */
export function useToolRuns(useTool: AgentTool, name: string): boolean {
  return runsNamedTool.get(useTool)?.(name) ?? true;
}

/**
 * Unwraps to the real tool before anything else, so its gate, approvals, checkpoint, audit
 * and activity all name that tool exactly as a direct call would.
 */
export function useToolAgentTool(
  wrapper: AgentTool,
  runnable: ReadonlyMap<string, AgentTool>,
  catalogRunners: ReadonlyMap<string, AgentTool>,
  host: ToolHost,
): AgentTool {
  // What runs a call to the tool `name` names: the tool, the catalog of the connector that
  // find_tool found it in, or nothing.
  const targetOf = (name: string) => {
    const tool = runnable.get(name);
    const reason = tool
      ? undefined
      : unavailableToolReason(host.request.unavailableToolReasons, name);
    const connectorId = host.foundConnectorTools?.get(name);
    return {
      tool,
      reason,
      runner: !tool && !reason && connectorId ? catalogRunners.get(connectorId) : undefined,
    };
  };
  const useTool: AgentTool = {
    ...wrapper,
    // Deferred schedule and memory tools must not race a sibling call.
    executionMode: "sequential",
    execute: async (toolCallId, params, signal, onUpdate) => {
      const { name, arguments: args } = params as { name: string; arguments?: unknown };
      const { tool, reason, runner } = targetOf(name);
      if (runner) {
        const call = { id: name, arguments: args ?? {} };
        const validated = validateToolArguments(runner, {
          type: "toolCall",
          id: toolCallId,
          name: runner.name,
          arguments: call as never,
        });
        return runner.execute(toolCallId, validated, signal, onUpdate);
      }
      if (!tool) {
        host.queue.push({
          type: "tool",
          name: USE_TOOL,
          args: params as Record<string, unknown>,
          executionId: JSON.stringify([
            "pi-tool",
            host.agentNamespace ?? "main",
            providerToolCallId(host.providerToolCallIds, toolCallId),
          ]),
          response: host.modelResponses,
        });
        throw new Error(reason ?? `${name} is not available. Use a name find_tool lists.`);
      }
      const prepared = tool.prepareArguments?.(args ?? {}) ?? args ?? {};
      const validated = validateToolArguments(tool, {
        type: "toolCall",
        id: toolCallId,
        name,
        arguments: prepared as never,
      });
      return tool.execute(toolCallId, validated, signal, onUpdate);
    },
  };
  runsNamedTool.set(useTool, (name) => {
    const { tool, runner } = targetOf(name);
    return Boolean(tool || runner);
  });
  return useTool;
}
