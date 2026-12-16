import { isRealtimeHandoffClientNonce, outsideRunToolRequiresApproval } from "@rakazo/core";
import type { RunContext } from "../assembly/run-context.js";

/**
 * Whether a handoff run asks before this built-in: a handoff run follows the policy of a run from
 * outside, so only that run's safe tools go without a card. A helper inherits the handoff, but its
 * own work still starts without anyone hearing about it, so starting one asks too.
 */
export function realtimeHandoffToolAsks(toolName: string): boolean {
  return toolName === "run_subagent" || outsideRunToolRequiresApproval("webhook", toolName);
}

/** Only a run started by this call can receive its steering. Helpers inherit that origin. */
export async function runTookRealtimeHandoff(ctx: RunContext): Promise<boolean> {
  if (isRealtimeHandoffClientNonce(ctx.source.callClientNonce)) return true;
  if (!ctx.run.delegatedFromRunId) return false;
  if (ctx.state.realtimeHandoff !== undefined) return ctx.state.realtimeHandoff;
  const seen = new Set([ctx.runId]);
  let parent: string | null = ctx.run.delegatedFromRunId;
  while (parent) {
    // An incomplete ancestry cannot establish permission to bypass a card.
    if (seen.has(parent)) return true;
    seen.add(parent);
    const origin: {
      delegatedFromRunId: string | null;
      sourceMessage: { clientNonce: string | null } | null;
    } | null = await ctx.deps.prisma.run.findFirst({
      where: { id: parent, spaceId: ctx.run.spaceId },
      select: { delegatedFromRunId: true, sourceMessage: { select: { clientNonce: true } } },
    });
    if (!origin || isRealtimeHandoffClientNonce(origin.sourceMessage?.clientNonce)) {
      ctx.state.realtimeHandoff = true;
      return true;
    }
    parent = origin.delegatedFromRunId;
  }
  ctx.state.realtimeHandoff = false;
  return false;
}
