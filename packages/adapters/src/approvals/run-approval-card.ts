import { PHONE_APP_USAGE_TOOL } from "@rakazo/contracts";
import { organizationPolicyForSpace, phoneApprovalTarget } from "@rakazo/db";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import type { ApprovalCardOptions } from "./approval-ask.js";
import { buildApprovalAskBlock } from "./approval-ask.js";

export async function runApprovalCard(ctx: RunContext, call: ToolCall, card: ApprovalCardOptions) {
  const { deps, run, runId, bot } = ctx;
  const { name, args, applied } = call;
  return buildApprovalAskBlock(
    applied!.effect.id,
    name,
    name === "update_bot" && "previousInstructions" in args ? { ...args, botId: bot.id } : args,
    ctx.secrets,
    {
      ...card,
      phoneReview:
        name === PHONE_APP_USAGE_TOOL
          ? (
              await phoneApprovalTarget(
                deps.prisma,
                { ...run, runId },
                { id: applied!.effect.id, kind: name, request: args },
                "issue",
                ctx.secrets,
              )
            )?.revision
          : undefined,
      onceOnly:
        card.onceOnly ||
        !(await organizationPolicyForSpace(deps.prisma, run.spaceId)).allowPermanentApprovals,
    },
  );
}
