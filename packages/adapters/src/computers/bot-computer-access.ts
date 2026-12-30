export type ComputerAction = "use" | "operate";

export interface BotComputerGrant {
  id: string;
  botId: string;
  computerId: string;
  actions: readonly ComputerAction[];
  interactiveChatOnly?: boolean;
  expiresAt?: string | null;
  revokedAt?: string | null;
}

export type BotComputerAccessReason =
  | "allowed"
  | "deployment_disabled"
  | "isolation_failed"
  | "no_grant"
  | "grant_revoked"
  | "grant_expired"
  | "action_not_granted"
  | "interactive_chat_required"
  | "machine_offline";

export type BotComputerAccessDecision =
  | {
      allowed: true;
      reason: "allowed";
      grantId: string;
    }
  | {
      allowed: false;
      reason: Exclude<BotComputerAccessReason, "allowed">;
    };

export interface EvaluateBotComputerAccessInput {
  botId: string;
  computerId: string;
  action: ComputerAction;
  deploymentEnabled: boolean;
  isolationPassed: boolean;
  online: boolean;
  isInteractiveChat: boolean;
  grants: readonly BotComputerGrant[];
  now?: Date;
}

function actionGranted(grant: BotComputerGrant, action: ComputerAction): boolean {
  if (grant.actions.includes(action)) return true;
  // "operate" implies "use".
  return action === "use" && grant.actions.includes("operate");
}

/**
 * Evaluate explicit bot-to-computer access policy (deny by default).
 * Separate from approval prompts: "Never ask" must never bypass this check.
 */
export function evaluateBotComputerAccess(
  input: EvaluateBotComputerAccessInput,
): BotComputerAccessDecision {
  if (!input.deploymentEnabled) {
    return { allowed: false, reason: "deployment_disabled" };
  }
  if (!input.isolationPassed) {
    return { allowed: false, reason: "isolation_failed" };
  }
  if (!input.online) {
    return { allowed: false, reason: "machine_offline" };
  }

  const nowMs = (input.now ?? new Date()).getTime();
  const matching = input.grants.filter(
    (grant) => grant.botId === input.botId && grant.computerId === input.computerId,
  );
  if (matching.length === 0) {
    return { allowed: false, reason: "no_grant" };
  }

  let failureReason: Exclude<BotComputerAccessReason, "allowed"> = "grant_revoked";
  for (const grant of matching) {
    if (grant.revokedAt) {
      continue;
    }
    if (grant.expiresAt) {
      const expiresMs = Date.parse(grant.expiresAt);
      if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
        failureReason = "grant_expired";
        continue;
      }
    }
    if (!actionGranted(grant, input.action)) {
      failureReason = "action_not_granted";
      continue;
    }
    if (grant.interactiveChatOnly && !input.isInteractiveChat) {
      failureReason = "interactive_chat_required";
      continue;
    }
    return { allowed: true, reason: "allowed", grantId: grant.id };
  }

  return { allowed: false, reason: failureReason };
}

/**
 * Filter computers down to those the bot has an active grant for so discovery
 * calls never leak the existence of ungranted devices.
 */
export function filterGrantedComputers<T extends { id: string; online: boolean }>(input: {
  botId: string;
  computers: readonly T[];
  grants: readonly BotComputerGrant[];
  action?: ComputerAction;
  deploymentEnabled: boolean;
  isolationPassed: boolean;
  isInteractiveChat: boolean;
  now?: Date;
}): T[] {
  const action = input.action ?? "use";
  return input.computers.filter(
    (computer) =>
      evaluateBotComputerAccess({
        botId: input.botId,
        computerId: computer.id,
        action,
        deploymentEnabled: input.deploymentEnabled,
        isolationPassed: input.isolationPassed,
        online: computer.online,
        isInteractiveChat: input.isInteractiveChat,
        grants: input.grants,
        now: input.now,
      }).allowed,
  );
}
