import type { MessageBlock } from "@rakazo/contracts";

type InteractiveCardState = "pending" | "answered" | "expired" | "dismissed" | "ended";

type InteractiveCardLifecycleContext = {
  runId: string | null;
  runStatus: string | null;
  nowMs?: number;
};

/** True while a tool_question block is still pending and has not passed its expiresAt deadline. */
export function isToolQuestionOpen(
  block: { kind: string; status?: string; expiresAt?: string },
  nowMs = Date.now(),
): boolean {
  if (block.kind !== "tool_question" || block.status !== "pending") return false;
  if (block.expiresAt === undefined) return true;
  const expiresAtMs = Date.parse(block.expiresAt);
  return !Number.isFinite(expiresAtMs) || expiresAtMs > nowMs;
}

/**
 * Single source of truth for an interactive card's lifecycle state, combining the stored block
 * fields with its owning run's status and wall-clock expiry.
 */
export function resolveInteractiveCardState(
  block: MessageBlock,
  context: InteractiveCardLifecycleContext,
): InteractiveCardState | null {
  switch (block.kind) {
    case "ask": {
      if (block.expired) return "expired";
      if (block.dismissed) return "dismissed";
      if (block.status === "answered") return "answered";
      if (!context.runId || context.runStatus !== "waiting_input") return "ended";
      return "pending";
    }
    case "tool_question": {
      if (block.status === "accepted") return "answered";
      if (block.status === "declined") return "dismissed";
      if (block.status === "expired" || !isToolQuestionOpen(block, context.nowMs)) {
        return "expired";
      }
      if (
        !context.runId ||
        (context.runStatus !== "running" && context.runStatus !== "waiting_input")
      ) {
        return "ended";
      }
      return "pending";
    }
    case "choice": {
      if (block.answerId === "_dismissed") return "dismissed";
      return block.answerId ? "answered" : "pending";
    }
    case "mcp_approval": {
      if (block.status === "connected") return "answered";
      if (block.status === "dismissed") return "dismissed";
      return "pending";
    }
    case "app_connect": {
      return block.status === "connected" ? "answered" : "pending";
    }
    default:
      return null;
  }
}
