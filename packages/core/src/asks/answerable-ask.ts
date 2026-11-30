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
  // A tool's question is answered while its run is still running: the call waits on it.
  const runningRunIds = runIds("running");
  for (const message of snapshot.messages) {
    if (!message.runId) continue;
    const pending = (kind: string, open: (status?: string) => boolean) =>
      message.blocks.some((block) => block.kind === kind && open(block.status));
    if (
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

/**
 * Computer requests whose waiting run asked another member. Only the person asked can answer
 * Skip or I'm done; everyone else in the Space can still watch, open, and take the computer.
 */
export function computerRequestsWaitingOnOthers(
  snapshot: AskSnapshot | null,
  userId?: string,
): Set<string> {
  const others = new Set<string>();
  if (!snapshot || !userId) return others;
  const runs = snapshot.activeRuns ?? (snapshot.run ? [snapshot.run] : []);
  const otherRunIds = new Set(
    runs
      .filter((run) => run.status === "waiting_takeover" && run.userId && run.userId !== userId)
      .map((run) => run.id),
  );
  for (const message of snapshot.messages) {
    if (
      message.runId &&
      otherRunIds.has(message.runId) &&
      message.blocks.some((block) => block.kind === "computer")
    ) {
      others.add(message.id);
    }
  }
  return others;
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
