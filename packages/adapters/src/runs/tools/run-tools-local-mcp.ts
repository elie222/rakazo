import { redactSecrets } from "@rakazo/core";
import { IMPORT_LOCAL_MCP_TOOL } from "../../mcp/local/local-mcp.tool-definition.js";
import { localMcpAllowed } from "../../mcp/local/local-mcp-connector.js";
import { localMcpImport } from "../../mcp/local/local-mcp-protocol.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import {
  connectedUserComputer,
  lastDeviceValue,
  requestedComputer,
} from "./run-tools-user-computer.js";

/** Opens the import on the owner's computer. What to run is chosen and approved there. */
async function importLocalMcp(ctx: RunContext, call: ToolCall) {
  const { run, runId, bot, thread, deps } = ctx;
  const { signal } = ctx.context;
  if (!(await localMcpAllowed(deps.prisma, run.spaceId)))
    return call.finish({ error: "Personal MCP servers are turned off in this space." });
  const target = requestedComputer(call.args);
  if (target.error) return call.finish({ error: target.error });
  const connected = await connectedUserComputer(ctx, target.computerId);
  if (connected && "error" in connected) return call.finish(connected);
  if (!connected || connected.device.screenOnly)
    return call.finish({
      error: "That computer is not connected. Ask the user to open the Rakazo desktop app on it.",
    });
  try {
    const answer = await lastDeviceValue(
      connected.devices.request<unknown>(
        connected.owner,
        {
          method: "localMcp",
          botId: bot.id,
          runId,
          scope: { spaceId: run.spaceId, threadId: thread.id },
          operation: { kind: "import" },
        },
        signal,
        connected.device.deviceId,
      ),
    );
    return call.finish(localMcpImport.parse(answer));
  } catch (error) {
    if (signal.aborted) throw error;
    const reason = error instanceof Error ? error.message : "the import failed";
    return call.finish({ error: redactSecrets(reason, ctx.secrets) });
  }
}

export const localMcpTools: ToolHandlers = { [IMPORT_LOCAL_MCP_TOOL]: importLocalMcp };
