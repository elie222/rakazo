import type { MessageBlock } from "@rakazo/contracts";
import { isSecretAskBlock } from "../runs/action-approval.js";

type AskSnapshot = {
  messages: readonly {
    id: string;
    runId?: string | null;
    blocks: readonly { kind: string; status?: string; input?: string; approvalEffectId?: string }[];
  }[];
  run?: { id: string; status: string; userId?: string } | null;
  activeRuns?: readonly { id: string; status: string; userId?: string }[];
};

export function answerableAskMessageIds(
  snapshot: AskSnapshot | null,
  userId?: string,
): Set<string> {
  const answerable = new Set<string>();
  if (!snapshot) return answerable;
  const ownRuns = (snapshot.activeRuns ?? (snapshot.run ? [snapshot.run] : [])).filter(
    (run) => !userId || run.userId === userId,
  );
  const runIds = (status: string) =>
    new Set(ownRuns.filter((run) => run.status === status).map((run) => run.id));
  const waitingRunIds = runIds("waiting_input");
  const takeoverRunIds = runIds("waiting_takeover");
  // A tool's question is answered while its run is still running: the call waits on it.
  const runningRunIds = runIds("running");
  for (const message of snapshot.messages) {
    if (!message.runId) continue;
    const pending = (kind: string, open: (status?: string) => boolean) =>
      message.blocks.some((block) => block.kind === kind && open(block.status));
    if (
      (userId &&
        takeoverRunIds.has(message.runId) &&
        message.blocks.some((block) => block.kind === "computer")) ||
      (waitingRunIds.has(message.runId) && pending("ask", (status) => status !== "answered")) ||
      (runningRunIds.has(message.runId) &&
        pending("tool_question", (status) => status === "pending"))
    ) {
      answerable.add(message.id);
    }
  }
  return answerable;
}

/** Secret requests can only be dismissed by the user of their run. */
export function dismissableAskMessageIds(
  snapshot: AskSnapshot | null,
  userId?: string,
): Set<string> {
  const dismissable = new Set<string>();
  if (!snapshot || !userId) return dismissable;
  const runs = snapshot.activeRuns ?? (snapshot.run ? [snapshot.run] : []);
  const ownedRunIds = new Set(
    runs
      .filter((run) => run.status === "waiting_input" && run.userId === userId)
      .map((run) => run.id),
  );
  for (const message of snapshot.messages) {
    if (
      message.runId &&
      ownedRunIds.has(message.runId) &&
      message.blocks.some((block) => isSecretAskBlock(block) && block.status !== "answered")
    ) {
      dismissable.add(message.id);
    }
  }
  return dismissable;
}

export function selectedAskActionLabel(
  answer: string,
  actions?: readonly { id: string; label: string }[],
): string {
  return resolveAskChoice(answer, actions)?.label ?? answer;
}

export function resolveAskChoice(
  answer: string,
  actions?: readonly { id: string; label: string }[],
): { id: string; label: string } | undefined {
  if (!actions?.length) return undefined;
  const trimmed = answer.trim();
  if (!trimmed) return undefined;
  const byId = actions.find((action) => action.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return actions.find((action) => action.label.trim().toLowerCase() === lower);
}

/**
 * Custom text answered inline on an option card (not matching a preset option and not duplicated
 * as a separate chat message below). Shared by web and mobile cards.
 */
export function inlineCustomAskAnswer(
  answer: string | undefined,
  actions: readonly { id: string; label: string }[] | undefined,
  answerIsSeparate?: boolean,
): string | undefined {
  if (answerIsSeparate || !answer) return undefined;
  const trimmed = answer.trim();
  if (!trimmed) return undefined;
  if (resolveAskChoice(trimmed, actions)) return undefined;
  return trimmed;
}

/** Echo the phone revision from the tapped message, never a newer snapshot. */
export function threadCardAnswer(
  message: { runId?: string; id: string; blocks?: readonly MessageBlock[] },
  answer: string,
) {
  const target = { runId: message.runId ?? "", messageId: message.id, answer };
  const ask = message.blocks?.find((block) => block.kind === "ask" && block.status !== "answered");
  if (ask?.kind !== "ask" || !ask.approvalEffectId || !ask.phoneReview) return target;
  return { ...target, approvalEffectId: ask.approvalEffectId, phoneReview: ask.phoneReview };
}
