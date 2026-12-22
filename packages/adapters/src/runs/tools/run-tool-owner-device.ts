import { extractForcedSkillName } from "@rakazo/core";
import { IMPORT_LOCAL_MCP_TOOL } from "../../mcp/local/local-mcp.tool-definition.js";
import { LOCAL_MCP_CONNECTOR_ID } from "../../mcp/local/local-mcp-connector.js";
import {
  routineComputerFingerprint,
  routineRunUsesOwnerComputer,
} from "../../routines/routine-owner-computer.js";
import { listAgentSkillRecords } from "../../tools/skill-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { isSubagentToolExecution } from "../lifecycle/run-effects.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolRequest } from "./run-tool-request.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "./run-tool-selection.js";
import { USER_COMPUTER_TOOLS } from "./run-tools-user-computer.js";

/**
 * Why the owner's own device is off in this run even though the run is theirs: a routine whose
 * permission was turned off or edited mid-run, or a routine or webhook task handed to the run.
 */
export async function ownerDeviceRefusal(
  ctx: RunContext,
  device: "computer" | "phone",
): Promise<string | undefined> {
  const { prisma } = ctx.deps;
  if (ctx.source.ownerComputerRoutine) {
    const prompt = ctx.task.prompt;
    if (
      !(await routineRunUsesOwnerComputer(prisma, ctx.run)) ||
      ((prompt.includes("@") || extractForcedSkillName(prompt)) &&
        routineComputerFingerprint(prompt, await listAgentSkillRecords(prisma, ctx.run)) === null)
    )
      return `This routine no longer has permission to use the user's ${device}.`;
  }
  const handedOver = await prisma.steeringMessage.findFirst({
    where: {
      runId: ctx.runId,
      claimedAt: { not: null },
      originTrigger: { in: ["routine", "webhook"] },
    },
    select: { id: true, originTrigger: true },
  });
  if (!handedOver) return undefined;
  const joined = handedOver.originTrigger === "webhook" ? "A webhook" : "A routine";
  return `${joined} joined this run, so the user's ${device} is off until the run ends.`;
}

/** Before the gate, so a run that may never reach the user's computer shows no approval card. */
export async function ownerComputerRefusal(ctx: RunContext, request: ToolRequest) {
  const { name, executionId } = request;
  // A built-in never routes to a connector.
  const localMcp =
    name === IMPORT_LOCAL_MCP_TOOL ||
    (!BUILTIN_AGENT_TOOL_NAMES.has(name) &&
      request.connectorCall.route?.connectorId === LOCAL_MCP_CONNECTOR_ID);
  if (!localMcp && !USER_COMPUTER_TOOLS.has(name) && name !== "user_computer_list")
    return undefined;
  if (
    !ctx.source.userComputerOwner ||
    !ctx.deps.userDevices ||
    (localMcp && !ctx.context.ownerChat)
  )
    return refusal(
      "user_computer_unavailable",
      "The user's computer is not available in this run.",
    );
  if (isSubagentToolExecution(executionId))
    return refusal("helper_user_computer", "Helpers cannot use the user's computer.");
  const refused = await ownerDeviceRefusal(ctx, "computer");
  return refused ? refusal("user_computer_unavailable", refused) : undefined;
}
