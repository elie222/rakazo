import type { MessageBlock } from "@rakazo/contracts";
import { isApprovalAskBlock } from "../runs/action-approval.js";

type InteractiveCardState = "pending" | "answered" | "expired" | "dismissed" | "ended";

type InteractiveCardEvent = "answer" | "dismiss" | "expire" | "end_run" | "reopen";

type InteractiveCardLifecycleContext = {
  runId: string | null;
  runStatus: string | null;
  nowMs?: number;
};

/**
 * Explicit lifecycle state machine for interactive thread cards. Terminal states (`dismissed`,
 * `expired`, `ended`) never return to `pending`; `answered` can only reopen when an MCP
 * assignment is explicitly removed.
 */
const INTERACTIVE_CARD_TRANSITIONS: Readonly<
  Record<
    InteractiveCardState,
    Readonly<Partial<Record<InteractiveCardEvent, InteractiveCardState>>>
  >
> = {
  pending: {
    answer: "answered",
    dismiss: "dismissed",
    expire: "expired",
    end_run: "ended",
  },
  answered: {
    reopen: "pending",
  },
  dismissed: {},
  expired: {},
  ended: {},
};

export function transitionInteractiveCard(
  from: InteractiveCardState,
  event: InteractiveCardEvent,
): InteractiveCardState | null {
  return INTERACTIVE_CARD_TRANSITIONS[from][event] ?? null;
}

export function canTransitionInteractiveCard(
  from: InteractiveCardState,
  event: InteractiveCardEvent,
): boolean {
  return transitionInteractiveCard(from, event) !== null;
}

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
      if (block.status === "connected") return "answered";
      if (block.status === "dismissed") return "dismissed";
      return "pending";
    }
    default:
      return null;
  }
}

/**
 * Applies the `pending -> dismissed` transition to a stored interactive card block.
 * Returns the updated block, or `null` when the block is not dismissible or already settled.
 */
export function dismissInteractiveCardBlock(block: MessageBlock): MessageBlock | null {
  switch (block.kind) {
    case "ask": {
      if (block.status === "answered" || block.expired || block.dismissed) return null;
      return {
        ...block,
        status: "answered",
        dismissed: true,
        ...(isApprovalAskBlock(block) ? { answer: "deny" } : {}),
      };
    }
    case "tool_question": {
      if (block.status !== "pending") return null;
      return { ...block, status: "declined" };
    }
    case "choice": {
      if (block.answerId) return null;
      return { ...block, answerId: "_dismissed" };
    }
    case "mcp_approval": {
      if (block.status === "connected" || block.status === "dismissed") return null;
      return { ...block, status: "dismissed" };
    }
    case "app_connect": {
      if (block.status === "connected" || block.status === "dismissed") return null;
      return { ...block, status: "dismissed" };
    }
    default:
      return null;
  }
}
