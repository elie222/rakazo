import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type {
  BotSecretDestination,
  LoginFieldInput,
  MessageBlock,
  OneTimeCodeTarget,
} from "@rakazo/contracts";
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_SECRET_VALUE_MAX_LENGTH,
  connectionToolRuleValue,
  encodeLoginSecret,
  loginAnswerValue,
  MessageBlock as MessageBlockSchema,
  normalizeOneTimeCode,
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  approvalEffectStatusSources,
  BACKGROUND_HELPER_TRIGGER,
  ClientError,
  callIdFromClientNonce,
  instructionUpdateDiff,
  isApprovalAskBlock,
  isConversationalRun,
  isSecretAskBlock,
  messageReaction,
  resolveAskChoice,
  resolveChatAppAskChoice,
  SITE_SENDING_TOOLS,
  toolAllowsStandingApproval,
} from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import { recordSecurityEvent } from "../account/security-events.js";
import {
  currentBatchStandingApproval,
  saveApprovalRule,
  storedBatchActions,
} from "../bots/approval-settings.js";
import { expireComputerExecutionLeases } from "../computers/computers.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import {
  JsonColumnMismatchError,
  JsonObject,
  readJsonColumn,
  reportJsonColumnOnce,
} from "../database/json-column.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";
import { deleteRunSecretsInTransaction } from "../runs/run-secrets.js";
import {
  RUN_TURN_CHECKPOINT_KIND,
  retireIntroTurnCheckpoint,
} from "../runs/run-turn-checkpoint.js";
import { publishSpaceChange } from "../spaces/space-changes.js";
import { notifyCommittedEvent, notifyRealtime } from "./event-stream.js";
import type { FinalizeRunResult } from "./events.js";
import { appendEventInTransaction, transientRunEventsWhere } from "./events.js";
import { changeMessageBlocks, readMessageBlocks } from "./message-blocks.js";
import { createThreadMessageInTransaction, loadMessageAuthor } from "./messages.js";
import { editOutgoingDraft } from "./outgoing-draft.js";
import { createPendingSteeringRun, releaseUnreadHandovers } from "./thread-steering.js";

export const STRATEGIC_INITIATIVE_NONCE_PREFIX = "strategic-initiative";

/** A one-time answer longer than a saved value may be. Nothing is stored or echoed. */
export class AnswerTooLongError extends Error {
  constructor() {
    super("This answer is too long.");
    this.name = "AnswerTooLongError";
  }
}

export interface PauseRunForInput {
  /** A helper asks in its originating chat, validated against its source card. */
  requestThreadId?: string;
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
  blocks: MessageBlock[];
  /**
   * Unredacted choice actions for resume. Persisted only on the run checkpoint
   * (not in message blocks) so clients still see redacted labels.
   */
  offeredActions?: Array<{ id: string; label: string }>;
  /** Commits with the pause, as a job that must exist once the run waits. */
  onPaused?: (tx: Prisma.TransactionClient) => Promise<void>;
}

const CHOICE_ASK_CHECKPOINT_KIND = "choice_ask_v1";

function choiceAskCheckpoint(actions: Array<{ id: string; label: string }>): string {
  return JSON.stringify({ kind: CHOICE_ASK_CHECKPOINT_KIND, actions });
}

function resumeChoiceLabel(
  selected: { id: string; label: string },
  checkpoint: string | null | undefined,
): string {
  if (!checkpoint) return selected.label;
  try {
    const parsed = JSON.parse(checkpoint) as {
      kind?: string;
      actions?: Array<{ id?: unknown; label?: unknown }>;
    };
    if (parsed.kind !== CHOICE_ASK_CHECKPOINT_KIND || !Array.isArray(parsed.actions)) {
      return selected.label;
    }
    const offered = parsed.actions.find((action) => action.id === selected.id);
    return typeof offered?.label === "string" && offered.label.length > 0
      ? offered.label
      : selected.label;
  } catch {
    return selected.label;
  }
}

/**
 * A conversational run's request and earlier answers stay in thread history, so its resumed
 * attempt gets just the answer. A background run's prompt never reaches the thread, so it keeps
 * its instructions and every earlier answer; otherwise the resumed attempt forgets them.
 */
function resumePrompt(
  run: { trigger: string; task?: { prompt: string } | null },
  question: string,
  answer: string,
): string {
  if (isConversationalRun(run.trigger)) return answer;
  return [run.task?.prompt.trim(), `${question.trim()}\nAnswer: ${answer}`]
    .filter(Boolean)
    .join("\n\n");
}

export interface AnswerRunInput {
  /** A composer message already accepted in this transaction, never client-supplied. */
  answerMessageId?: string;
  spaceId: string;
  threadId: string;
  runId: string;
  messageId: string;
  answeredByUserId: string;
  answer: string;
  /** Identifies a spoken answer as part of a live voice call. */
  clientNonce?: string;
  /** A login card's answer, one per requested field. */
  fields?: LoginFieldInput[];
  /** A login card's answer from apps that predate `fields`; `answer` carries its password. */
  username?: string;
  /** Only for a login card: false uses the login for this run only instead of saving it. */
  remember?: false;
  /** Turns down a pending secret request; only the run's user can, and nothing is stored. */
  dismiss?: boolean;
  /** Ends an approval card nobody answered in time, as a deny the run is told expired. */
  expired?: boolean;
}

/** What a call whose approval card expired unanswered returns to the bot. */
export const APPROVAL_EXPIRED_RESULT = {
  error:
    "Nobody answered the approval request in time, so this was not done. Don't retry in this run; mention it in your reply.",
  expired: true,
} as const;

/** What request_secret returns to the bot once the user dismissed its card. */
const DISMISSED_SECRET_RESULT = { ok: false, dismissed: true } as const;
const DISMISSED_SECRET_PROMPT = "The user dismissed this request.";

export interface RunSecretWriter {
  withPrepared?<T>(
    prisma: PrismaClient,
    input: AnswerRunInput,
    commit: (writer: RunSecretWriter) => Promise<T>,
  ): Promise<T>;
  store(input: {
    botId: string;
    credential?: BotSecretDestination;
    /** The site a code card was shown for. */
    oneTimeCode?: OneTimeCodeTarget;
    /** False for a login card answered with "Save to Vault" off. */
    remember: boolean;
    runId: string;
    userId: string;
    spaceId: string;
    plaintext: string;
    tx: Prisma.TransactionClient;
  }): Promise<void>;
}

/**
 * The first unanswered ask in one stored message, read entry by entry so a sibling block the current
 * schema rejects cannot hide the card. `entry` is the row's own object, so a write-back can replace
 * exactly that block with `changeMessageBlocks` and leave the rest as they were stored.
 */
export function pendingAskIn(message: { id: string; blocks: unknown }) {
  for (const block of readMessageBlocks(message).blocks) {
    if (block.kind !== "ask" || block.status === "answered") continue;
    const parsed = MessageBlockSchema.safeParse(block);
    if (parsed.success && parsed.data.kind === "ask") {
      return { entry: block, ask: parsed.data };
    }
  }
  return undefined;
}

/** How many of a run's newest bot messages a card lookup scans. */
export const PENDING_ASK_SCAN = 50;

/** True when typed text can answer the ask: a question, not an approval or a request for a secret. */
export function isTextAnswerableAsk(ask: Extract<MessageBlock, { kind: "ask" }>) {
  return !isApprovalAskBlock(ask) && !isSecretAskBlock(ask);
}

async function findPendingAsk(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runId: string },
) {
  const messages = await tx.message.findMany({
    where: {
      threadId: input.threadId,
      runId: input.runId,
      role: "bot",
    },
    orderBy: { seq: "desc" },
    take: PENDING_ASK_SCAN,
    select: { id: true, blocks: true },
  });
  for (const message of messages) {
    const pendingAsk = pendingAskIn(message);
    if (pendingAsk) return { messageId: message.id, pendingAsk: pendingAsk.ask };
  }
  return null;
}

async function commitAnswerRunInput(
  tx: Prisma.TransactionClient,
  input: AnswerRunInput,
  runSecretWriter?: RunSecretWriter,
): Promise<{
  threadId: string;
  seq: number;
  approval?: { decision: string; effectKind: string; effectId: string };
} | null> {
  // Thread row first, then run rows — the same order as clearThread and finalizeRun, so a
  // concurrent clear cannot deadlock against this transaction.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
  const run = await tx.run.findFirst({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      OR: [
        { threadId: input.threadId },
        {
          trigger: BACKGROUND_HELPER_TRIGGER,
          sourceMessage: { threadId: input.threadId, thread: { spaceId: input.spaceId } },
        },
      ],
      status: "waiting_input",
    },
    select: {
      botId: true,
      userId: true,
      checkpoint: true,
      trigger: true,
      clientNonce: true,
      taskId: true,
      task: { select: { prompt: true } },
    },
  });
  // An answer resumes the run with its user's credentials and rules, so in a shared space only
  // that user answers its cards; anyone else's message starts a run of their own.
  if (!run || run.userId !== input.answeredByUserId) return null;
  const message = await tx.message.findFirst({
    where: {
      id: input.messageId,
      threadId: input.threadId,
      runId: input.runId,
      role: "bot",
    },
  });
  const found = message ? pendingAskIn(message) : undefined;
  if (!message || !found) return null;
  const { entry: pendingAskEntry, ask: pendingAsk } = found;
  const approvalAsk = isApprovalAskBlock(pendingAsk);
  const secretAsk = isSecretAskBlock(pendingAsk);
  const choiceAsk = !approvalAsk && !secretAsk && Boolean(pendingAsk.actions?.length);
  const selectedChoice = choiceAsk ? resolveAskChoice(input.answer, pendingAsk.actions) : undefined;
  const dismissed = Boolean(input.dismiss);
  // A secret request can be turned down; every other card needs an answer.
  if (dismissed && (!secretAsk || input.answer)) return null;
  const expired = Boolean(input.expired);
  if (expired && (!approvalAsk || input.answer !== "deny")) return null;
  const secretRequest = {
    runId: input.runId,
    spaceId: input.spaceId,
    kind: "request_secret",
    status: "intended",
  };
  if (
    dismissed &&
    !(await tx.externalEffect.findFirst({ where: secretRequest, select: { id: true } }))
  )
    return null;
  if (secretAsk && !dismissed && !runSecretWriter) return null;
  // A code is answered as the page will take it; anything that is not a code is not stored.
  const code =
    secretAsk && !dismissed && pendingAsk.oneTimeCode
      ? normalizeOneTimeCode(input.answer)
      : undefined;
  if (secretAsk && !dismissed && pendingAsk.oneTimeCode && !code) return null;
  const loginAsk = secretAsk && !dismissed && pendingAsk.credential?.auth.type === "login";
  const login = loginAsk ? loginAnswerValue(pendingAsk.loginFields, input) : undefined;
  // Login fields belong only to a login card, which cannot be saved without them.
  if (loginAsk ? !login : input.username !== undefined || input.fields !== undefined) return null;
  if (input.remember !== undefined && !loginAsk) return null;
  if (secretAsk && input.answer.length > BOT_SECRET_VALUE_MAX_LENGTH)
    throw new AnswerTooLongError();
  let approvalEffect: {
    id: string;
    kind: string;
    request: Prisma.JsonValue;
    batchActions: Prisma.JsonValue;
  } | null = null;
  let editedInstructions: string | undefined;
  let editedDraft: ReturnType<typeof editOutgoingDraft>;
  let approvalAnswer = input.answer;
  if (approvalAsk && pendingAsk.instructionUpdate && input.answer.startsWith("{")) {
    try {
      const edited = JSON.parse(input.answer);
      if (
        typeof edited.instructions !== "string" ||
        edited.instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH ||
        Object.keys(edited).length !== 1
      )
        return null;
      editedInstructions = edited.instructions;
      approvalAnswer = "allow";
    } catch {
      return null;
    }
  }
  let standingApproval:
    | { site: string | undefined; tools: NonNullable<ReturnType<typeof storedBatchActions>> }
    | undefined;

  if (approvalAsk) {
    if (pendingAsk.outgoingDraft && input.answer !== "deny") approvalAnswer = "allow";
    if (!pendingAsk.actions?.some((action) => action.id === approvalAnswer)) return null;
    approvalEffect = await tx.externalEffect.findFirst({
      where: {
        id: pendingAsk.approvalEffectId,
        spaceId: input.spaceId,
        runId: input.runId,
        status: "intended",
      },
    });
    if (!approvalEffect) return null;
    if (pendingAsk.outgoingDraft && approvalAnswer === "allow") {
      editedDraft = editOutgoingDraft(approvalEffect, pendingAsk.outgoingDraft, input.answer);
      if (!editedDraft) return null;
    }
    if (pendingAsk.instructionUpdate) {
      if (
        approvalEffect.kind !== "update_bot" ||
        pendingAsk.instructionUpdate.botId !== run.botId ||
        (approvalAnswer !== "allow" && approvalAnswer !== "deny") ||
        run.userId !== input.answeredByUserId
      )
        return null;
    }
    if (input.answer === "always") {
      if (run.userId !== input.answeredByUserId) return null;
      // A request to a site allows only that site. A batch allows its individual actions.
      const site = alwaysAllowedSite(approvalEffect);
      let tools: NonNullable<ReturnType<typeof storedBatchActions>> = [];
      if (!site && approvalEffect.kind !== "web_fetch") {
        try {
          const actions = storedBatchActions(approvalEffect.batchActions, approvalEffect.id) ?? [
            approvalEffect.kind,
          ];
          tools = await currentBatchStandingApproval(
            tx,
            actions.filter((tool) => typeof tool !== "string" || toolAllowsStandingApproval(tool)),
          );
        } catch (error) {
          if (!(error instanceof JsonColumnMismatchError)) throw error;
          reportJsonColumnOnce("Skipping standing approval for invalid batch actions", error.row);
        }
      }
      standingApproval = { site, tools };
      // A legacy card can still acknowledge one call. Show what was actually approved.
      if (!site && tools.length === 0) approvalAnswer = "allow";
    }
  }

  // A composer reply to the creation intro or a daily check-in starts the user's turn.
  // Preserve its source so the resumed run can prove who started it.
  const answersOpener =
    run.trigger === "created" ||
    (run.trigger === "routine" &&
      Boolean(run.clientNonce?.startsWith(`${STRATEGIC_INITIATIVE_NONCE_PREFIX}:`)));
  const resumedTrigger = answersOpener && !approvalAsk && !secretAsk ? "user" : run.trigger;
  const queued = await tx.run.updateMany({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      OR: [
        { threadId: input.threadId },
        {
          trigger: BACKGROUND_HELPER_TRIGGER,
          sourceMessage: { threadId: input.threadId, thread: { spaceId: input.spaceId } },
        },
      ],
      status: "waiting_input",
    },
    data: {
      status: "queued",
      ...(resumedTrigger !== run.trigger
        ? {
            trigger: resumedTrigger,
            ...(input.answerMessageId ? { sourceMessageId: input.answerMessageId } : {}),
          }
        : {}),
      ...(choiceAsk ? { checkpoint: null } : {}),
    },
  });
  if (queued.count !== 1) return null;
  // The answer starts the user's task. Replaying the intro would keep its hidden
  // instruction to greet the user and ask what they want as the model's request.
  if (run.trigger === "created" && resumedTrigger === "user") {
    await retireIntroTurnCheckpoint(tx, { id: input.runId, spaceId: input.spaceId });
  }

  const recordedAnswer = secretAsk ? "" : (selectedChoice?.id ?? approvalAnswer);
  const callId = callIdFromClientNonce(input.clientNonce);
  const recordsCallUtterance = Boolean(callId && !secretAsk);

  // Give spoken answers the same durable, call-scoped user utterance as other voice turns.
  // Secret asks stay out of message history; the call UI requires those answers on screen.
  if (recordsCallUtterance) {
    const blocks = [{ kind: "text" as const, text: input.answer }];
    const utterance = await createThreadMessageInTransaction(tx, {
      threadId: input.threadId,
      role: "user",
      blocks,
      botId: run.botId,
      authorUserId: input.answeredByUserId,
      runId: input.runId,
      clientNonce: input.clientNonce,
    });
    const author = await loadMessageAuthor(tx, input.answeredByUserId);
    await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: run.botId,
      type: "thread.message.created",
      runId: input.runId,
      payload: { messageId: utterance.id, role: "user", blocks, callId, author },
    });
  }

  if (approvalAsk) {
    if (pendingAsk.instructionUpdate) {
      if (editedInstructions !== undefined) {
        const stored = await tx.externalEffect.findUniqueOrThrow({
          where: { id: approvalEffect!.id },
        });
        // The approved action is rebuilt from this request, so another shape is rejected.
        const request = readJsonColumn(
          JsonObject,
          stored.request,
          { table: "external_effects", column: "request", id: stored.id },
          "reject",
        );
        await tx.externalEffect.update({
          where: { id: approvalEffect!.id },
          data: {
            request: { ...request, instructions: editedInstructions } as Prisma.InputJsonObject,
            idempotencyKey: approvalEffectKey(input.runId, approvalEffect!.kind, {
              ...request,
              instructions: editedInstructions,
            }),
          },
        });
      }
    }
    const decided =
      approvalAnswer === "allow" || approvalAnswer === "always" ? "approved" : "denied";
    const answered = await tx.externalEffect.updateMany({
      where: { id: approvalEffect!.id, status: approvalEffectStatusSources(decided) },
      // An expired card carries a result, so a later call may ask again: nobody denied it.
      data: {
        status: decided,
        ...(editedDraft ? { request: editedDraft.request as Prisma.InputJsonValue } : {}),
        ...(expired ? { result: APPROVAL_EXPIRED_RESULT } : {}),
      },
    });
    // The run's waiting_input -> queued claim above already serializes answers to this card.
    if (answered.count !== 1)
      throw new ClientError("CONFLICT", "This request was already answered.");
    if (standingApproval) {
      const { site, tools } = standingApproval;
      // Saved where the member's confirmations apply in this Space: the account or its override.
      for (const tool of site ? [site] : tools) {
        const target =
          typeof tool === "string"
            ? { matchKind: site ? "site" : "tool", matchValue: tool }
            : {
                matchKind: "connection_tool",
                matchValue: connectionToolRuleValue(tool),
              };
        await saveApprovalRule(
          tx,
          { userId: input.answeredByUserId, spaceId: input.spaceId },
          { effect: "always_allow", ...target },
        );
      }
    }
  } else if (dismissed) {
    // Nothing is stored. The bot's request_secret call returns the dismissal, and the resumed
    // run is told why.
    await tx.externalEffect.updateMany({
      where: secretRequest,
      data: { status: "completed", result: DISMISSED_SECRET_RESULT },
    });
    await tx.task.update({
      where: { id: run.taskId },
      data: { prompt: resumePrompt(run, pendingAsk.text, DISMISSED_SECRET_PROMPT) },
      select: { id: true },
    });
  } else if (secretAsk) {
    await runSecretWriter!.store({
      botId: run.botId,
      credential: pendingAsk.credential,
      oneTimeCode: pendingAsk.oneTimeCode,
      remember: input.remember !== false,
      runId: input.runId,
      userId: run.userId,
      spaceId: input.spaceId,
      plaintext: login ? encodeLoginSecret(login) : (code ?? input.answer),
      tx,
    });
    await tx.externalEffect.updateMany({
      where: {
        runId: input.runId,
        spaceId: input.spaceId,
        kind: "request_secret",
        status: approvalEffectStatusSources("approved"),
      },
      data: {
        status: "approved",
        ...(pendingAsk.credential ? { result: { credentialSaved: pendingAsk.credential } } : {}),
      },
    });
  } else {
    const resumeLabel = selectedChoice
      ? resumeChoiceLabel(selectedChoice, run.checkpoint)
      : undefined;
    await tx.task.update({
      where: { id: run.taskId },
      data: {
        prompt: resumePrompt(
          { ...run, trigger: resumedTrigger },
          pendingAsk.text,
          selectedChoice ? `Selected choice ${selectedChoice.id}: ${resumeLabel}` : input.answer,
        ),
      },
      select: { id: true },
    });
  }

  // Only the answered block is replaced: entries a read drops, or that a later release stored,
  // stay in the row as they were, as `changeMessageBlocks` documents.
  const edited = changeMessageBlocks(message, (block) =>
    block === pendingAskEntry
      ? {
          ...block,
          status: "answered" as const,
          answer: recordedAnswer,
          ...(!secretAsk && input.answerMessageId
            ? { answerMessageId: input.answerMessageId }
            : {}),
          ...(dismissed ? { dismissed: true as const } : {}),
          ...(expired ? { expired: true as const } : {}),
          ...(input.remember === false ? { remembered: false as const } : {}),
          ...(editedDraft && pendingAsk.outgoingDraft
            ? { outgoingDraft: { ...pendingAsk.outgoingDraft, values: editedDraft.values } }
            : {}),
          ...(editedInstructions !== undefined && pendingAsk.instructionUpdate
            ? {
                instructionUpdate: { ...pendingAsk.instructionUpdate, after: editedInstructions },
                detail: instructionUpdateDiff(
                  pendingAsk.instructionUpdate.before,
                  editedInstructions,
                ),
              }
            : {}),
        }
      : block,
  );
  if (!edited) return null;
  await tx.message.update({ where: { id: message.id }, data: { blocks: edited.stored } });
  const updated = await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: run.botId,
    type: "thread.message.updated",
    runId: input.runId,
    payload: { messageId: message.id, role: "bot", blocks: edited.blocks },
  });
  return {
    threadId: updated.threadId,
    seq: updated.seq,
    ...(approvalEffect
      ? {
          approval: {
            decision: approvalAnswer,
            effectKind: approvalEffect.kind,
            effectId: approvalEffect.id,
          },
        }
      : {}),
  };
}

export async function answerRunInput(
  prisma: PrismaClient,
  input: AnswerRunInput,
  realtime?: RealtimeFanout,
  runSecretWriter?: RunSecretWriter,
): Promise<boolean> {
  const commit = (writer = runSecretWriter) =>
    prisma.$transaction(
      async (tx: Prisma.TransactionClient) => commitAnswerRunInput(tx, input, writer),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    );
  // Unwrapping space keys can wait on the key manager; keep that wait outside the transaction.
  await contentEncryptionOf(prisma)?.ring.all(input.spaceId);
  const committed =
    runSecretWriter?.withPrepared && !input.dismiss
      ? await runSecretWriter.withPrepared(prisma, input, commit)
      : await commit();

  if (!committed) return false;
  if (committed.approval) {
    await recordSecurityEvent({
      type: "approval.decided",
      userId: input.answeredByUserId,
      spaceId: input.spaceId,
      metadata: {
        decision: committed.approval.decision,
        effectKind: committed.approval.effectKind,
        effectId: committed.approval.effectId,
        runId: input.runId,
      },
    });
  }
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  await publishSpaceChange(realtime, input.spaceId, "runs");
  return true;
}

/** The caller holds the thread row lock acquired while accepting the new user message. */
export async function retireWaitingQuestionInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    runId: string;
    answer: string;
    answerMessageId: string;
  },
): Promise<boolean> {
  const answer = input.answer.trim();
  if (!answer) return false;
  const where = {
    id: input.runId,
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: input.botId,
    status: "waiting_input",
  };
  const run = await tx.run.findFirst({ where, select: { taskId: true, userId: true } });
  if (!run) return false;
  const messages = await tx.message.findMany({
    where: { threadId: input.threadId, runId: input.runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  const questions: Array<{
    id: string;
    stored: Prisma.InputJsonArray;
    blocks: MessageBlock[];
  }> = [];
  for (const message of messages) {
    const { blocks } = readMessageBlocks(message);
    const pending = blocks.filter((block) => block.kind === "ask" && block.status !== "answered");
    // Never implicitly dismiss credentials or authorize an external effect, even on a mixed card.
    if (
      pending.some(
        (block) => block.kind === "ask" && (block.input === "secret" || block.approvalEffectId),
      )
    )
      return false;
    if (!pending.length) continue;
    // Answer only these blocks and keep every sibling exactly as the row stores it.
    const edited = changeMessageBlocks(message, (block) =>
      block.kind === "ask" && block.status !== "answered"
        ? {
            ...block,
            status: "answered" as const,
            answer,
            answerMessageId: input.answerMessageId,
          }
        : block,
    );
    if (!edited) continue;
    questions.push({ id: message.id, stored: edited.stored, blocks: edited.blocks });
  }
  if (!questions.length) return false;
  const now = new Date();
  const retired = await tx.run.updateMany({
    where,
    data: {
      status: "cancelled",
      completedAt: now,
      checkpoint: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    },
  });
  if (retired.count !== 1) return false;
  await tx.externalEffect.deleteMany({
    where: { runId: input.runId, kind: RUN_TURN_CHECKPOINT_KIND, status: RUN_TURN_CHECKPOINT_KIND },
  });
  await deleteRunSecretsInTransaction(tx, [
    { id: input.runId, userId: run.userId, spaceId: input.spaceId },
  ]);
  await tx.attempt.updateMany({
    where: { runId: input.runId, status: "waiting_input" },
    data: { status: "cancelled", finishedAt: now },
  });
  await tx.task.updateMany({
    where: { id: run.taskId, runs: { none: { status: { in: [...ACTIVE_RUN_STATUSES] } } } },
    data: { status: "cancelled" },
  });
  for (const question of questions) {
    await tx.message.update({ where: { id: question.id }, data: { blocks: question.stored } });
    await appendEventInTransaction(tx, {
      ...input,
      type: "thread.message.updated",
      allowCancelledRun: true,
      payload: { messageId: question.id, role: "bot", blocks: question.blocks },
    });
  }
  await appendEventInTransaction(tx, { ...input, type: "run.cancelled", payload: {} });
  return true;
}

/**
 * The card a waiting run waits on when a typed message can answer it: a question, never an
 * approval or a request for a secret. Composer eligibility and a group's choice of the member a
 * plain message answers read the same card, so a message never targets what its text cannot answer.
 */
export async function findTextAnswerableAsk(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runId: string },
) {
  const found = await findPendingAsk(tx, input);
  return found && isTextAnswerableAsk(found.pendingAsk) ? found : null;
}

/** A waiting run's card that typed text can answer, with the message row that stores it. */
export type TextAnswerableAsk = NonNullable<Awaited<ReturnType<typeof findTextAnswerableAsk>>>;

/**
 * True for a bot card that only asks a typed question of another group member. Plain messages
 * from this sender never answer it, so it is not conversation that moved past the sender's card.
 */
async function waitsOnAnotherMember(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; answeredByUserId: string },
  message: { role: string; runId: string | null },
  blocks: MessageBlock[],
) {
  if (
    message.role !== "bot" ||
    !message.runId ||
    !blocks.every((block) => block.kind === "ask" && isTextAnswerableAsk(block)) ||
    !blocks.some((block) => block.kind === "ask" && block.status !== "answered")
  )
    return false;
  const run = await tx.run.findFirst({
    where: {
      id: message.runId,
      spaceId: input.spaceId,
      status: "waiting_input",
      userId: { not: input.answeredByUserId },
    },
    select: { id: true },
  });
  return Boolean(run);
}

/** Read-only eligibility shared by image admission and composer free-text answers. */
export async function eligibleWaitingTextAnswer(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    runId: string;
    answeredByUserId: string;
    answer: string;
    beforeMessageSeq?: number;
    /** A user message accepted by the composer in the same transaction. */
    answerMessageId?: string;
    /** Strict reaction target, which must identify this run's pending question. */
    messageId?: string;
    /** A composer quote; matching questions bypass recency, other quotes use the usual latest-message check. */
    replyToMessageId?: string;
  },
): Promise<string | null> {
  const answer = input.answer.trim();
  if (!answer) return null;
  const found = await findTextAnswerableAsk(tx, input);
  if (!found) return null;
  if (input.messageId !== undefined) {
    if (input.messageId !== found.messageId) return null;
  } else if (input.replyToMessageId !== found.messageId) {
    // Reactions are projected beneath their target, not new transcript messages, and an unquoted
    // message also passes over newer questions that wait on other members.
    let beforeSeq = input.beforeMessageSeq;
    while (true) {
      const latest = await tx.message.findFirst({
        where: {
          threadId: input.threadId,
          ...(beforeSeq === undefined ? {} : { seq: { lt: beforeSeq } }),
        },
        orderBy: { seq: "desc" },
        select: {
          id: true,
          seq: true,
          role: true,
          runId: true,
          blocks: true,
          replyToMessageId: true,
        },
      });
      if (!latest) return null;
      // A row that lost entries held more than the one emoji a reaction is.
      const { blocks, intact } = readMessageBlocks(latest);
      if (latest.id === found.messageId) break;
      const passedOver =
        intact &&
        (messageReaction({ ...latest, blocks }) ||
          (input.replyToMessageId === undefined &&
            (await waitsOnAnotherMember(tx, input, latest, blocks))));
      if (!passedOver) return null;
      beforeSeq = latest.seq;
    }
  }
  return found.messageId;
}

/** Commit only answers that pass the same read-only composer eligibility check. */
export async function answerWaitingRunWithTextInTransaction(
  tx: Prisma.TransactionClient,
  input: Parameters<typeof eligibleWaitingTextAnswer>[1],
): Promise<{ threadId: string; seq: number } | null> {
  const messageId = await eligibleWaitingTextAnswer(tx, input);
  return messageId
    ? commitAnswerRunInput(tx, { ...input, messageId, answer: input.answer.trim() })
    : null;
}

/**
 * A 1:1 chat-app text that picks an option of the question its sender's own waiting run asks
 * answers it, as the composer would: same eligibility and commit. Returns the resumed run, or null
 * when the text is not such a choice and stays a message of its own.
 */
export async function answerChatAppChoiceInTransaction(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botId: string; userId: string; text: string },
  message: { id: string; seq: number },
): Promise<string | null> {
  const waiting = await tx.run.findMany({
    where: {
      threadId: input.threadId,
      botId: input.botId,
      userId: input.userId,
      status: "waiting_input",
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true },
  });
  for (const run of waiting.filter((row) => row.status === "waiting_input")) {
    const found = await findTextAnswerableAsk(tx, { threadId: input.threadId, runId: run.id });
    const choice = found && resolveChatAppAskChoice(input.text, found.pendingAsk.actions);
    if (!choice) continue;
    const answered = await answerWaitingRunWithTextInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      runId: run.id,
      answeredByUserId: input.userId,
      answer: choice.id,
      beforeMessageSeq: message.seq,
      answerMessageId: message.id,
    });
    if (!answered) continue;
    await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
    return run.id;
  }
  return null;
}

export async function pauseRunForInput(
  prisma: PrismaClient,
  input: PauseRunForInput,
  realtime?: RealtimeFanout,
): Promise<FinalizeRunResult | false> {
  const requestThreadId = input.requestThreadId ?? input.threadId;
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Thread row first, then run rows — the same order as clearThread and finalizeRun, so a
    // concurrent clear cannot deadlock against this transaction.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${requestThreadId} FOR UPDATE`;
    const paused = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        ...(input.requestThreadId
          ? {
              trigger: BACKGROUND_HELPER_TRIGGER,
              sourceMessage: {
                threadId: input.requestThreadId,
                botId: input.botId,
                thread: { spaceId: input.spaceId },
              },
            }
          : {}),
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      data: {
        status: "waiting_input",
        leaseOwner: null,
        leaseExpiresAt: null,
        wakeAt: null,
        ...(input.offeredActions?.length
          ? { checkpoint: choiceAskCheckpoint(input.offeredActions) }
          : {}),
      },
    });
    if (paused.count !== 1) return null;
    await expireComputerExecutionLeases(tx, { runId: input.runId });

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: { status: "waiting_input", finishedAt: new Date() },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to pause");
    await input.onPaused?.(tx);

    const message = await createThreadMessageInTransaction(tx, {
      threadId: requestThreadId,
      role: "bot",
      blocks: input.blocks,
      botId: input.botId,
      runId: input.runId,
    });
    const response = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: requestThreadId,
      botId: input.botId,
      type: "thread.message.created",
      runId: input.runId,
      payload: { messageId: message.id, role: "bot", blocks: input.blocks },
    });
    const run = await tx.run.findUnique({
      where: { id: input.runId },
      select: { userId: true },
    });
    const waitingEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: requestThreadId,
      botId: input.botId,
      type: "run.waiting_input",
      runId: input.runId,
      payload: {
        ...(run?.userId ? { userId: run.userId } : {}),
        ...(input.requestThreadId ? { trigger: BACKGROUND_HELPER_TRIGGER } : {}),
      },
    });
    await tx.event.deleteMany({
      where: { runId: input.runId, ...transientRunEventsWhere() },
    });
    await releaseUnreadHandovers(tx, input.runId);
    const continuationRunId = input.requestThreadId
      ? null
      : await createPendingSteeringRun(tx, input);
    return {
      threadId: waitingEvent.threadId,
      seq: waitingEvent.seq,
      continuationRunId,
      firstResponseRunId: response.firstResponse ? input.runId : undefined,
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  if (!committed) return false;
  await notifyCommittedEvent(
    prisma,
    realtime,
    committed.threadId,
    committed.seq,
    committed.firstResponseRunId,
  );
  await publishSpaceChange(realtime, input.spaceId, "runs");
  return { continuationRunId: committed.continuationRunId };
}

function alwaysAllowedSite(effect: {
  kind: string;
  request: Prisma.JsonValue;
}): string | undefined {
  if (!SITE_SENDING_TOOLS.has(effect.kind)) return undefined;
  const request = effect.request as { url?: unknown } | null;
  return typeof request?.url === "string" ? urlSite(request.url) : undefined;
}
