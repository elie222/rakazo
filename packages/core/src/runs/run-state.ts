import type { RunStatus, RunTrigger, ThreadMessage } from "@rakazo/contracts";

export const LIVE_HELPER_PREFIX = "subagent:";
export const HELPER_LABELS = {
  running: "Running",
  stopped: "Stopped",
  failed: "Failed",
  done: "Completed",
} as const;

/** Only persisted running cards identify independent background helpers. */
export function isRunningHelperCard(
  message: Pick<ThreadMessage, "id" | "blocks"> | null | undefined,
) {
  return (
    !!message &&
    !message.id.startsWith(LIVE_HELPER_PREFIX) &&
    !message.id.startsWith("progress:") &&
    message.blocks.some((block) => block.kind === "subagent" && block.status === "running")
  );
}

/** Runs the bot is working on, which the chat shows as working. */
export const WORKING_RUN_STATUSES = [
  "queued",
  "leased",
  "running",
] as const satisfies readonly RunStatus[];
/** Runs paused on the user: an answer, an approval, or a computer takeover. Their card is the state. */
export const WAITING_ON_USER_RUN_STATUSES = [
  "waiting_input",
  "waiting_takeover",
] as const satisfies readonly RunStatus[];
export const ACTIVE_RUN_STATUSES = [
  ...WORKING_RUN_STATUSES,
  ...WAITING_ON_USER_RUN_STATUSES,
] as const satisfies readonly RunStatus[];
/** Runs that hold new work in the queue. A pending card holds no compute. */
export const QUEUE_HOLDING_RUN_STATUSES = ACTIVE_RUN_STATUSES.filter(
  (status) => status !== "waiting_input",
);
export const GROUP_HANDOFF_NONCE_PREFIX = "group-stage:";
export function groupHandoffStage(nonce: string | null) {
  if (!nonce?.startsWith(GROUP_HANDOFF_NONCE_PREFIX)) return;
  const [requestId, , stage] = nonce.slice(GROUP_HANDOFF_NONCE_PREFIX.length).split(":");
  if (requestId && stage) return { requestId, stage: Number(stage) };
}
export const APP_CONNECTION_FOLLOW_UP_NONCE_PREFIX = "app-connected:";
/** Turns that wait for their chat to be free instead of joining the run working in it. */
export const CHAT_WAITING_RUN_TRIGGERS = [
  "routine",
  "bot_message",
] as const satisfies readonly RunTrigger[];

export function isAppConnectionFollowUp(run: { trigger: string; clientNonce: string | null }) {
  return (
    run.trigger === "follow_up" &&
    run.clientNonce?.startsWith(APP_CONNECTION_FOLLOW_UP_NONCE_PREFIX) === true
  );
}
const TERMINAL: RunStatus[] = ["completed", "failed", "cancelled"];
/**
 * These turns carry their own prompt and must not take a user message as steering.
 * Routine and webhook runs are not the conversation, and neither is a wake from another bot:
 * its reply goes back to that bot. The creation intro can only ask what it is for; a message
 * that lands during any of them waits, and the continuation after the turn finishes answers it.
 */
const NON_CONVERSATIONAL_RUN_TRIGGERS = new Set([
  "routine",
  "webhook",
  "created",
  "tickets",
  "bot_message",
  "helper",
]);

/**
 * Background triggers do internal work that must not leak into the chat: the
 * sidebar must not show them as activity and the bot transcript must not render
 * their steps/text. Ticket work reports through board comments and its status.
 * Existing ask and approval cards can still request user input.
 */
export const BACKGROUND_RUN_TRIGGERS = ["tickets"] as const;
const BACKGROUND_RUN_TRIGGER_SET = new Set<string>(BACKGROUND_RUN_TRIGGERS);

export function isBackgroundRunTrigger(trigger: string | null | undefined): boolean {
  return BACKGROUND_RUN_TRIGGER_SET.has(trigger ?? "");
}

/** Turns started by a person talking to the bot right now, who is waiting for its answer. */
export const PERSON_RUN_TRIGGERS = [
  "user",
  "follow_up",
  "reaction",
  "messaging",
] as const satisfies readonly RunTrigger[];

const allowed: Record<RunStatus, RunStatus[]> = {
  // completed: a queued schedule handed to the run already working in its chat as steering.
  queued: ["leased", "completed", "cancelled"],
  leased: ["running", "queued", "cancelled"],
  running: [
    "waiting_input",
    "waiting_takeover",
    "completed",
    "failed",
    "cancelled",
    "leased",
    "queued",
  ],
  waiting_input: ["queued", "leased", "cancelled"],
  waiting_takeover: ["queued", "leased", "cancelled"],
  completed: [],
  failed: ["queued"],
  cancelled: [],
};

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return allowed[from]?.includes(to) ?? false;
}

/** The statuses a run may move to `to` from, for the `where` of a write that sets its status. */
export function runStatusSources(to: RunStatus): { in: RunStatus[] } {
  return {
    in: (Object.keys(allowed) as RunStatus[]).filter((from) => allowed[from].includes(to)),
  };
}

export function assertTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal run transition ${from} -> ${to}`);
  }
}

export function isActive(status: RunStatus): boolean {
  return (ACTIVE_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

export function isRunWorking(status: string | null | undefined): boolean {
  return WORKING_RUN_STATUSES.some((working) => working === status);
}

export function workingRoutineName(
  runs: readonly {
    status: string;
    botId?: string;
    trigger?: string;
    routineName?: string | null;
  }[],
): string | undefined {
  const running = runs.filter((candidate) => candidate.status === "running");
  const [run] = running;
  if (running.length !== 1 || run?.trigger !== "routine") return undefined;
  const otherBotWorking = runs.some(
    (candidate) => isRunWorking(candidate.status) && candidate.botId !== run.botId,
  );
  return (!otherBotWorking && run.routineName?.trim()) || undefined;
}

export function isRunWaitingOnUser(status: string | null | undefined): boolean {
  return WAITING_ON_USER_RUN_STATUSES.some((waiting) => waiting === status);
}

export function isTerminal(status: string): boolean {
  return TERMINAL.includes(status as RunStatus);
}

/** A failed reply to a typed message, which its sender can run again. */
export function canRetryRun(
  run:
    | { status: string; trigger?: string | null; userId?: string | null; retryable?: boolean }
    | null
    | undefined,
  userId: string | null | undefined,
): boolean {
  return (
    run?.status === "failed" &&
    run.trigger === "user" &&
    run.retryable === true &&
    Boolean(userId) &&
    run.userId === userId
  );
}

/**
 * A helper the bot started in the background. It works in a thread of its own, so the chat
 * that started it stays free, and its result comes back there as a HELPER_RESULT_TRIGGER run.
 */
export const BACKGROUND_HELPER_TRIGGER = "helper";
export const HELPER_RESULT_TRIGGER = "helper_result";
/** The result a stopped background helper's card settles with, beside status "failed". */
export const STOPPED_HELPER_RESULT = "stopped";

/**
 * How a helper card reads: a stopped helper settles as failed but did not fail, and shows no
 * body; otherwise the body is its result, or its progress while it works.
 */
export function helperCardState(block: { status: string; result?: string; progress?: string }): {
  stopped: boolean;
  failed: boolean;
  body: string;
} {
  const stopped = block.status === "failed" && block.result === STOPPED_HELPER_RESULT;
  return {
    stopped,
    failed: block.status === "failed" && !stopped,
    body: stopped ? "" : block.result || block.progress || "",
  };
}

/** A helper only holds up computer operations after a worker claimed that computer. */
export function computerUsingRuns(now: Date = new Date()) {
  return {
    OR: [
      { trigger: { not: BACKGROUND_HELPER_TRIGGER } },
      { computerUseStartedAt: { not: null }, leaseExpiresAt: { gt: now } },
    ],
  };
}

/** Prompt of a run created to answer messages that waited behind another turn. */
export const STEERING_CONTINUATION_PROMPT = "Respond to the user's steering context.";

/**
 * Whether a run reads its chat's whole history from this trigger alone. The creation intro reads
 * none. A routine reads only what its owner and this bot said, as its routine allows, so this
 * answers no: code that needs more decides from the routine itself.
 */
export function runReadsThreadHistory(trigger: string | null | undefined): boolean {
  return trigger !== "created" && trigger !== "routine";
}

/** Whether a run's turn is part of the thread's conversation and may take user steering. */
export function isConversationalRun(trigger: string | null | undefined): boolean {
  return !NON_CONVERSATIONAL_RUN_TRIGGERS.has(trigger ?? "");
}

/**
 * Whether an untargeted chat message may answer (or retire) a waiting run's question card.
 * Background runs such as routines and webhooks keep their cards open unless answered on the
 * card itself or via an explicit reply to that card; conversational turns, the onboarding
 * intro (`created`), and delegated bot tasks (`bot_message`) keep taking typed replies directly.
 */
export function takesUntargetedTextAnswer(trigger: string | null | undefined): boolean {
  return isConversationalRun(trigger) || trigger === "created" || trigger === "bot_message";
}

/**
 * Whether a message joins a busy run as steering. A webhook delivery never does, nothing steers a
 * non-conversational run, and a connected chat's message steers only a run started from a connected
 * chat in the same channel (or both in the bot's direct chat); otherwise it waits for its own run.
 */
export function messageSteersRun(
  messageTrigger: string,
  runTrigger: string | null | undefined,
  messageChannelId?: string,
  runChannelId?: string,
): boolean {
  if (messageTrigger === "webhook" || !isConversationalRun(runTrigger)) return false;
  return (
    messageTrigger !== "messaging" ||
    (runTrigger === "messaging" && messageChannelId === runChannelId)
  );
}

/**
 * A takeover wait holds only a conversational message it can take as steering. Any other
 * message passes it and gets its own run; the dispatcher then ends a wait the user has not
 * acted on so that run can start. `steerable` is false for messages that would not steer this run
 * (see `messageSteersRun`).
 */
export function messageBypassesTakeoverWait(
  run: { status?: string; trigger?: string | null },
  steerable = true,
): boolean {
  return run.status === "waiting_takeover" && !(steerable && isConversationalRun(run.trigger));
}

export function nextFence(current: number): number {
  return current + 1;
}
