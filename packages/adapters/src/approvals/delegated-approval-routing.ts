export interface ResolveDelegatedApprovalTargetInput {
  requestId: string;
  executingBotId: string;
  executingBotName: string;
  executingThreadId: string;
  /** The chat where the user originally asked the lead bot to delegate the task, if any. */
  originThreadId?: string | null;
  /** Whether the user in the origin chat is authorized to approve this specialist action. */
  originUserCanApprove: boolean;
}

export interface DelegatedApprovalTarget {
  requestId: string;
  /** Thread where the approval card should be rendered. */
  displayThreadId: string;
  /** Thread running the specialist request that the decision resumes or declines. */
  executingThreadId: string;
  executingBotId: string;
  executingBotName: string;
  /** True when the card is shown in the originating chat instead of the specialist's chat. */
  isDelegated: boolean;
}

/**
 * Route an approval card for a delegated bot action back to the originating chat
 * when authorized, while keeping the specialist's request identity intact (#6484).
 */
export function resolveDelegatedApprovalTarget(
  input: ResolveDelegatedApprovalTargetInput,
): DelegatedApprovalTarget {
  const origin = input.originThreadId?.trim() || null;
  const shouldRouteToOrigin =
    origin !== null && origin !== input.executingThreadId && input.originUserCanApprove;

  return {
    requestId: input.requestId,
    displayThreadId: shouldRouteToOrigin ? origin : input.executingThreadId,
    executingThreadId: input.executingThreadId,
    executingBotId: input.executingBotId,
    executingBotName: input.executingBotName,
    isDelegated: shouldRouteToOrigin,
  };
}
