import type {
  AdapterContext,
  AgentToolCompletion,
  BrowserProvider,
  ComputerRef,
  ConnectorTool,
  CredentialProxyProvider,
  CredentialProxySession,
  CredentialProxySignUp,
  MediaGenerationProvider,
  PaidServiceProvider,
  SandboxProvider,
  SemanticMemoryProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import type {
  AttachmentImageMimeType,
  ComputerMode,
  MessageBlock,
  ReplyMode,
  ToolStepCall,
} from "@rakazo/contracts";
import type { ToolStepOutcome } from "@rakazo/core";
import { createStreamingRedactor, toolResultTaintsRun } from "@rakazo/core";
import {
  isToolEffectIdempotencyKey,
  toolEffectIdempotencyKey,
} from "@rakazo/core/node/approval-effect-key";
import type {
  Bot,
  Computer,
  effectiveMemoryScope,
  PhoneChoice,
  RoutineItemNote,
  RoutineItemScope,
  Run,
  Task,
  Thread,
} from "@rakazo/db";
import { dropRunTurnCheckpoint, readJsonColumn, saveRunTurnCheckpoint } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type {
  ApprovalPausedToolResult,
  ApprovedEffectReplayQueue,
} from "../../approvals/approval-effect.js";
import {
  approvalPausedToolResult,
  approvedEffectOccurrence,
} from "../../approvals/approval-effect.js";
import { appendOutsideText } from "../../approvals/review-target-sources.js";
import type { ComputerExecutionLease } from "../../computers/computer-lifecycle.js";
import type { UnchangedVisualStreak } from "../../computers/screens/computer-tools.js";
import {
  PHONE_APP_USAGE_TOOL,
  phoneUsageReplay,
  storedPhoneUsage,
} from "../../devices/tools/phone-app-usage.tool-definition.js";
import type { selectRunConnections } from "../../integrations/connection-context.js";
import type { RunMediaSources } from "../../media/media-sources.js";
import type { loadBotMessageContext } from "../../messaging/bot-messages.js";
import { routineItemNotes } from "../../routines/items/routine-items.tool-definition.js";
import { namedAgentTools } from "../../runtime/pi/tools/pi-runtime-tools.js";
import type { inferScript } from "../../runtime/scripted-runtime.js";
import type { VaultItemUse } from "../../secrets/bot-secrets.js";
import { secretPausedToolResult } from "../../secrets/run-secret.js";
import { recordVaultItemUse } from "../../secrets/vault/vault-activity.js";
import { USE_TOOL } from "../../tools/builtin.tool-definition.js";
import { partitionTools } from "../../tools/builtin-tool-bridge.js";
import type { FleetRun } from "../../tools/fleet-tools.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import type { createRunWorkspaceCheckpoint } from "../lifecycle/run-lifecycle.js";
import { PausedTurnToolsUnavailableError } from "../lifecycle/run-lifecycle.js";
import { subagentMarksUnread } from "../lifecycle/run-notifications.js";
import { toolTargetName } from "../turn/answered-on-resume.js";
import type { ScreenTurn } from "../turn/screen-turn.js";
import { providerToolCallId, runToolCallIds } from "../turn/tool-call-ids.js";
import type { LoopGuardStreak } from "../turn/tool-loop.js";
import type { ToolRefusal } from "../turn/tool-refusal.js";
import {
  restoreTurnCheckpoint,
  resumingTurnCheckpointCalls,
  serializeTurnCheckpoint,
  unresolvedTurnCheckpointCalls,
} from "../turn/turn-checkpoint.js";
import type { ReplySnapshot } from "./reply-snapshot.js";
import { restoreReply, snapshotReply } from "./reply-snapshot.js";
import type { lazyRunComputer } from "./run-computer.js";
import { publishMessage } from "./run-messages.js";
import type { createRunTrustLoaders } from "./run-trust.js";

export type RunningHelper = Omit<Extract<MessageBlock, { kind: "subagent" }>, "kind">;

export type ScreenRelease = { computer: ComputerRef; context: AdapterContext; keepWarm: boolean };

export type EffectOccurrence = { executionId: string; fingerprint: string; occurrence: number };

export interface RunLeaseState {
  valid: boolean;
  /** The run reached a final state; the heartbeat stops renewing. */
  completed: boolean;
  /** A takeover keeps the computer lease past this attempt. */
  retainComputer: boolean;
  /** When the heartbeat last renewed both leases, so a failover is waited out only while they hold. */
  renewedAt: number;
  /** The attempt handed the run back after a database outage; it keeps its turn on the computer. */
  handedBack: boolean;
}

export interface RunComputerUseState {
  reason: "none" | "tool" | "takeover" | "script";
  tool: string | undefined;
  /** Set once the computer started, so cleanup releases its screen. */
  screenRelease: ScreenRelease | undefined;
}

export interface ReplyState {
  assembled: string;
  currentTextSegment: string;
  messageSegments: MessageBlock[];
  /**
   * Terminal subagent rows are published as their own messages (not appended to
   * messageSegments). Treat that like tool/step durable activity so we do not invent
   * an empty-run "done." completion afterward.
   */
  publishedTerminalSubagent: boolean;
  /**
   * Durable chat messages posted mid-turn (message_user / promoted narration).
   * Rehydrated from this run's prior progress rows so a resume after ask/takeover
   * still knows progress was already published (skip hollow finals; status outcome).
   */
  publishedMidTurnUserMessage: boolean;
  /**
   * Some runs hold back pre-tool narration instead of posting it as chat.
   * Keep the last segment in case the model supplies no final reply.
   */
  discardedMidTurnNarration: boolean;
  lastDiscardedMidTurnNarration: string;
  explicitNoResponse: boolean;
  assistantTurnText: string;
  midTurnUserTexts: string[];
  midTurnProgressCount: number;
  turnStartedAtMs: number;
  /** A message from the person mid-task starts a fresh budget from here (see "steered"). */
  progressBudgetStart: number;
  /** The first interim message after one may answer the person at once. */
  steeringReplyPending: boolean;
  /** The bot called a browser or desktop tool, so it may say at once that this will take a while. */
  computerTaskStarted: boolean;
  steeringResets: number;
  lastSteeringResetAt: number;
  /**
   * Notes on steps since the last interim message, in order; they come back as the reply when
   * nothing follows the last step.
   */
  workingNotes: string[];
  /** Text taken out before steps so far, joined as written, so a secret split across two is hidden. */
  narrationSoFar: string;
  /** What the bot wrote since its last step: empty means nothing follows the last step. */
  textSinceLastStep: string;
  /** The working line shows a note; tool status lines wait until the bot writes again. */
  narrationStatus: string | undefined;
  /**
   * Tool calls that land mid-sentence wait here until the narration catches up to a
   * sentence boundary, so the step chips never render in the middle of a clause.
   */
  pendingToolNames: string[];
  /** Every step label a call made, in call order, so its outcome can be saved on its step. */
  toolCalls: { label: string; executionId: string; tool?: string }[];
  /** How each finished call ended, by execution id. */
  toolOutcomes: Map<string, ToolStepOutcome>;
  /** What each call that shows as its own step was called with and returned, by execution id. */
  toolStepCalls: Map<string, ToolStepCall>;
  /** Characters of results the reply has kept so far, against its budget. */
  keptResultChars: number;
  /** Calls that finished before their call event was handled, kept once it is. */
  earlyCompletions?: Map<string, AgentToolCompletion>;
  /** The last screenshot a kept call returned, saved with the reply for its later turns. */
  latestScreenshot?: { executionId: string; mimeType: AttachmentImageMimeType; data: Uint8Array };
  pendingProgress: string;
  lastProgressAt: number;
  hasStreamedText: boolean;
  /**
   * Set by a tool call or a new assistant message: the next text starts a new
   * assistant turn and needs a break from the earlier text that stayed in this reply.
   */
  assistantTurnBreakPending: boolean;
  /** Replaced whenever a secret is added, so streamed progress hides it too. */
  redactor: ReturnType<typeof createStreamingRedactor>;
  /** The runtime's record of the turn as sent, stored with the final reply. */
  transcript?: string;
}

export interface ApprovalState {
  /** A tool paused the run for approval or protected input; the turn ends. */
  pausePending: boolean;
  /** The first card of parallel calls that need approval; the others wait for it. */
  request: Promise<ApprovalPausedToolResult> | undefined;
}

/** Which occurrence of an identical effect each tool call claims, across pauses. */
export interface EffectState {
  /** Next free occurrence per effect fingerprint. */
  counts: Map<string, number>;
  /** Occurrences assigned in this turn, saved with its checkpoint. */
  occurrences: EffectOccurrence[];
  restoredPending: EffectOccurrence | undefined;
  consumedIds: Set<string>;
  /** Turn snapshots captured before each tool call, by execution id. */
  pendingTurnCheckpoints: Map<string, () => string>;
  storedTurnCheckpoint: boolean;
}

export interface ScreenState {
  lastFrameId: string | undefined;
  unchangedVisualStreak: UnchangedVisualStreak;
  turn: ScreenTurn;
}

/** What one attempt changes while it runs. Every piece shares these objects by reference. */
export interface RunState {
  phoneChoice?: PhoneChoice;
  phoneReferences?: Map<string, string | null>;
  routineScript?: string;
  routineItemNotes?: RoutineItemNote[];
  lease: RunLeaseState;
  computerUse: RunComputerUseState;
  /**
   * Helpers whose running state this attempt persisted. Runtime cleanup can queue their
   * terminal events after the consumer exits, so the attempt settles them itself.
   */
  runningHelpers: Map<string, RunningHelper>;
  reply: ReplyState;
  approval: ApprovalState;
  effects: EffectState;
  screen: ScreenState;
  toolCallStreak: LoopGuardStreak;
  /** Set before the attempt enters a tool, including calls not yet streamed to the chat. */
  toolStarted?: true;
  /** Result fingerprints of finished calls, read when the next call is tracked. */
  toolResults: Map<string, string>;
  /** Calls refused before their tool ran, by execution id, for the log of a loop one causes. */
  toolRefusals?: Map<string, ToolRefusal>;
  /** Consecutive `computer_act`/`browser_act` batches over the action limit, this one included. */
  overLimitActionCalls: number;
  /**
   * Whether outside content has entered the run. A run someone else started begins tainted,
   * and so does a later attempt, including one with restored untrusted tool results. It only
   * informs the approval model (see planActionGate's reviewOnly), never refuses a call.
   */
  tainted: boolean;
  /**
   * Whether outside content other than the owner's own computer output (its shell, screen and
   * computer list) entered the run. Only the routine gate on that computer reads it, so a routine
   * can take several steps there without asking each time (see userComputerGate).
   */
  taintedBeyondOwnComputer?: boolean;
  /**
   * The text of the outside content this run read (tool results, the task of a run someone else
   * started, replayed history), normalized and capped, so Auto Review can tell which targets of a call only that
   * content named (see outsideOnlyTargets).
   */
  outsideText: string;
  /**
   * The instructions this attempt's model works from: the attempt-start snapshot its prompt
   * was built with, restored from the turn checkpoint on resume, and advanced only after a
   * successful own-instruction write in this attempt. Own instruction writes guard on it, so
   * a change that landed since the model last saw the text conflicts instead of being
   * overwritten. Undefined when an older checkpoint predates the baseline: such a resumed
   * attempt refuses own instruction writes rather than guessing.
   */
  ownInstructionsBaseline: string | undefined;
  /** Set once this run archives its own bot: it may only finish its reply. */
  selfArchived?: true;
  earlierAttempt: Promise<boolean> | undefined;
  /**
   * Hosts of the sites this run typed an approved wallet purchase into (fill_card, fill_pay_token):
   * the wallet owner approved paying there, so the pay click there asks nothing more.
   */
  walletHosts: Set<string>;
  /** Where the page browser last said its page was, which picks a login's site to fill on. */
  pageUrl?: string;
  /**
   * A desktop action ran since the page browser last reported `pageUrl`, so the page may have
   * changed: Auto Review treats what a page action types as going to a site the run was not given.
   */
  pageUrlUncertain?: boolean;
  locationSecrets?: string[];
  vaultUses: Set<string>;
  /** The run shared its answer to a team chat channel, so it may end without another reply. */
  teamChatBroadcastSent?: boolean;
  /** What this attempt opened with the credential proxy, made on first use. */
  credentialProxy?: {
    /** Each credential's session read, served until `until`, and the session's end as last read. */
    sessions: Map<
      string,
      { read: Promise<CredentialProxySession>; until: number; end: number | undefined }
    >;
    /** The setup of each computer this attempt used, by its reference id and credential. */
    setUp: Map<string, Promise<void>>;
    /** Connect calls run one at a time, each after this one. */
    connecting: Promise<unknown>;
    /** Connect calls let through to wait, by execution id, and the sign-up each was let through for. */
    waits: Map<string, CredentialProxySignUpState>;
    /** A sign-up the bot started and no call has finished waiting on. */
    signUp?: CredentialProxySignUpState;
  };
  handedOff: boolean;
  terminalCheckpointComplete: boolean;
}

/** A credential proxy sign-up and what came of it. */
export interface CredentialProxySignUpState {
  request: CredentialProxySignUp;
  /** The name it is saved under: the proxy's, or another with the same variable already saved. */
  name: string;
  /** The saved credential the proxy refused that it replaces, as read before it: only while so. */
  replaces?: { id: string; ciphertext: string };
  /** The answer of the call that finished waiting on it, for calls let through to wait on it too. */
  outcome?: Record<string, unknown>;
}

export interface RunComputerContext {
  stored: Computer;
  /** Where the computer starts this run, which can differ from `stored` before it provisions. */
  kind?: string;
  mode: ComputerMode;
  lease: ComputerExecutionLease | null;
  lazy: ReturnType<typeof lazyRunComputer>;
  /** Starts the computer on first use and copies the turn's files before each tool. */
  get: (reason: "tool" | "takeover" | "script", tool?: string) => Promise<ComputerRef>;
  /** Queue files from earlier messages; `get` copies them before the next computer tool. */
  copyEarlierFiles: (files: Array<Extract<MessageBlock, { kind: "file" | "image" }>>) => void;
  checkpoint: ReturnType<typeof createRunWorkspaceCheckpoint>;
  hostEnvironment: Awaited<ReturnType<NonNullable<SandboxProvider["environment"]>>> | undefined;
  /** False when the resolved computer provider cannot start a computer (e.g. SANDBOX_PROVIDER=none). */
  available: boolean;
  graphical: boolean;
  graphicalToolsAllowed: boolean;
  pageBrowserAllowed: boolean;
  /** Screenshots reach some model: this run's, a computer model, or a checkpoint resolver. */
  acceptsImages: boolean;
  /** This run's own model sees images, so read_file and web_fetch can hand it pictures. */
  modelSeesImages: boolean;
  heldForTakeover: boolean;
}

export interface RunSource {
  ownerStartedRun: boolean;
  meetingChat: boolean;
  messagingChannelRun: boolean;
  channelId: string | undefined;
  historySearchBeforeSeq: number;
  /** See historyMyChatsAllowed; claimed outside steering still revokes it per call. */
  myChatsAllowed: boolean;
  conversationThreadId?: string;
  voiceCall: boolean;
  callEndRun: boolean;
  callClientNonce: string | null;
  peerMessage: Awaited<ReturnType<typeof loadBotMessageContext>>;
  /** Whose own computer user_computer_shell may reach (see userComputerOwner). */
  userComputerOwner: string | undefined;
  /** A routine run its owner let use their computer: it may call only the tools it was offered. */
  ownerComputerRoutine: boolean;
}

export interface RunTools {
  routineItems?: RoutineItemScope;
  offered: ConnectorTool[];
  builtins: ConnectorTool[];
  connector: Map<string, ConnectorTool>;
  disabled: Set<string>;
  connectedPlugins: ReturnType<typeof selectRunConnections>;
  approvedReplays: ApprovedEffectReplayQueue;
}

export type RunTrust = ReturnType<typeof createRunTrustLoaders> & {
  /** Exact URLs a web search returned; fetching one needs no approval. */
  searchResultUrls: Set<string>;
};

export interface RunProviders {
  web: WebProvider;
  mediaGeneration: MediaGenerationProvider | undefined;
  /** Where this run's images and videos come from. */
  media: RunMediaSources;
  paidServices: PaidServiceProvider | undefined;
  /** Adds kept keys to the HTTPS calls of shell commands, for bots whose vault holds a credential. */
  credentialProxy: CredentialProxyProvider | undefined;
  browser: BrowserProvider;
  cloudAgent: ExecutorDeps["cloudAgent"];
}

/**
 * One attempt of one run: its immutable facts, the services it calls, and the mutable
 * {@link RunState}. Created once per attempt in continueRun and passed whole to tools and
 * the turn loop instead of closing over dozens of locals.
 */
export interface RunContext {
  deps: ExecutorDeps;
  providers: RunProviders;
  run: Run;
  runId: string;
  workerId: string;
  fence: number;
  attempt: { id: string };
  bot: Bot & { computer: Computer | null };
  thread: Thread;
  /** The member this chat is private to (a background helper inherits it), or null when shared. */
  privateMemberUserId: string | null;
  task: Task;
  /** Provider context for this run's calls; aborting the run aborts its signal. */
  context: AdapterContext;
  abortController: AbortController;
  /** Stops the model and its next tool calls; the run's own signal stays live to save and finish. */
  runtimeAbortController: AbortController;
  fleetRun: FleetRun;
  /** Every value redacted from what this run shows or stores. Grows during the run. */
  secrets: string[];
  source: RunSource;
  computer: RunComputerContext;
  tools: RunTools;
  trust: RunTrust;
  memory: {
    native: boolean;
    semantic: SemanticMemoryProvider | null;
    scope: ReturnType<typeof effectiveMemoryScope> | null;
  };
  scripted: boolean;
  script: ReturnType<typeof inferScript> | undefined;
  allowSilentEmptyRun: boolean;
  /** A group message that named no member: this member may end without replying. */
  groupReplyOptional: boolean;
  emptyResponseText: string | undefined;
  /** Messages mode keeps working text on the steps; only message_user and the final answer reach chat. */
  replyMode: ReplyMode;
  state: RunState;
  settleRunningHelpers: () => Promise<void>;
  stopHeartbeatAfterCompletion: () => void;
  pauseComputerLeaseRenewal: () => Promise<void>;
}

export async function settleRunningHelpers(
  deps: ExecutorDeps,
  run: Run,
  runningHelpers: Map<string, RunningHelper>,
) {
  for (const [agentId, block] of runningHelpers) {
    try {
      const stopped = {
        ...block,
        kind: "subagent",
        status: "failed",
        result: "stopped",
      } as const;
      await publishMessage(
        deps,
        run,
        "bot",
        [stopped],
        subagentMarksUnread(run.trigger, "failed"),
        undefined,
        stopped,
      );
      runningHelpers.delete(agentId);
    } catch (error) {
      // Cleanup must not mask the run outcome or prevent other helpers settling.
      getLogger().error("settle running helper", error);
    }
  }
}

/** Redact values a tool just revealed, including in progress already buffered. */
export function addRunSecrets(ctx: RunContext, values: string[]) {
  const { reply } = ctx.state;
  const additions = values.filter((value) => !ctx.secrets.includes(value));
  if (additions.length === 0) return;
  reply.pendingProgress += reply.redactor.finish();
  ctx.secrets.push(...additions);
  reply.redactor = createStreamingRedactor(ctx.secrets);
}

// Once per item and site per attempt: a sign-in types several fields, and a card's approval resumes
// the run, but a login typed on another of its sites shows there too. A command variable goes to
// the bot's shell, which is no site, so it is once per item however many commands get it.
export async function recordVaultUse(
  ctx: RunContext,
  tool: string,
  item: VaultItemUse,
  site?: string,
) {
  const use = JSON.stringify([item.id, site ?? null]);
  if (ctx.state.vaultUses.has(use)) return;
  ctx.state.vaultUses.add(use);
  const recorded = await recordVaultItemUse({
    bot: ctx.bot,
    spaceId: ctx.run.spaceId,
    // The run's person, whose vault holds the item.
    userId: ctx.run.userId,
    runId: ctx.runId,
    threadId: ctx.thread.id,
    tool,
    item,
    site,
  });
  if (!recorded) ctx.state.vaultUses.delete(use);
}

export function pauseForApproval(ctx: RunContext) {
  ctx.state.approval.pausePending = true;
  return approvalPausedToolResult();
}

export function pauseForSecret(ctx: RunContext) {
  ctx.state.approval.pausePending = true;
  return secretPausedToolResult();
}

/** The owner chose Never ask for this space. */
export async function neverAsks(ctx: RunContext) {
  return (await ctx.trust.loadAutoReviewPreference()).skipApprovals;
}

export async function isRunTainted(ctx: RunContext) {
  const { state } = ctx;
  // Own-computer output alone still leaves outside messages to check for.
  if (state.taintedBeyondOwnComputer) return true;
  state.earlierAttempt ??= ctx.deps.prisma.attempt
    .count({ where: { runId: ctx.runId } })
    .then((count) => count > 1);
  if ((await state.earlierAttempt) || (await ctx.trust.receivedOutsideMessage())) {
    state.tainted = true;
    state.taintedBeyondOwnComputer = true;
  }
  return state.tainted;
}

/** Like isRunTainted, but the owner's own computer output does not count. */
export async function isRunTaintedBeyondOwnComputer(ctx: RunContext) {
  await isRunTainted(ctx);
  return ctx.state.taintedBeyondOwnComputer === true;
}

/**
 * Fresh outside input applies the existing action protections for this run, and its text is kept
 * so Auto Review can tell which targets of a later call only it named.
 */
export async function markReadOutsideContent(
  ctx: RunContext,
  content?: unknown,
  from?: { ownComputer: boolean },
) {
  ctx.state.tainted = true;
  if (!from?.ownComputer) ctx.state.taintedBeyondOwnComputer = true;
  if (content !== undefined)
    ctx.state.outsideText = appendOutsideText(ctx.state.outsideText, content);
}

/** A change landed after this attempt's snapshot; only a fresh run can apply the rewrite. */
export const OWN_INSTRUCTIONS_CHANGED_ERROR =
  "Instructions changed since this run started, so your instructions were not saved. Ask the user to send their request again so a new run starts from the current instructions.";

/** An older checkpoint predates the baseline; a resumed attempt must not guess. */
export const OWN_INSTRUCTIONS_BASELINE_UNKNOWN_ERROR =
  "This resumed run cannot safely change its own instructions. Ask the user to send their request again so a new run starts from the current instructions.";

/** Give the new task its own occurrences while keeping retries anchored to the intro. */
export function seedIntroEffectOccurrences(
  effects: Pick<RunContext["state"]["effects"], "counts" | "consumedIds">,
  runId: string,
  receipts: readonly { id: string; kind: string; idempotencyKey: string }[],
): void {
  for (const { id, kind, idempotencyKey } of receipts) {
    effects.consumedIds.add(id);
    if (!isToolEffectIdempotencyKey(idempotencyKey, runId, kind)) continue;
    const prefix = `${runId}:${kind}:`;
    const [digest, suffix] = idempotencyKey.slice(prefix.length).split(":");
    const fingerprint = prefix + digest;
    const occurrence = Number(suffix ?? 0);
    effects.counts.set(fingerprint, Math.max(effects.counts.get(fingerprint) ?? 0, occurrence + 1));
  }
}

export function nextMutatingEffectOccurrence(
  ctx: RunContext,
  toolName: string,
  args: Record<string, unknown>,
  executionId: string,
  approvedKey?: string,
) {
  const effects = ctx.state.effects;
  const fingerprint = toolEffectIdempotencyKey(ctx.runId, toolName, args);
  const approved = approvedKey ? approvedEffectOccurrence(approvedKey, fingerprint) : undefined;
  // An edited approval keeps its original identity so a saved pre-edit call can recover after
  // execution. Reserve that occurrence when there was no saved turn to reserve it for us.
  if (
    approved === undefined &&
    approvedKey &&
    isToolEffectIdempotencyKey(approvedKey, ctx.runId, toolName)
  ) {
    const prefix = `${ctx.runId}:${toolName}:`;
    const [digest] = approvedKey.slice(prefix.length).split(":");
    const originalFingerprint = prefix + digest;
    const originalOccurrence = approvedEffectOccurrence(approvedKey, originalFingerprint) ?? 0;
    if ((effects.counts.get(originalFingerprint) ?? 0) <= originalOccurrence) {
      effects.occurrences.push({
        executionId,
        fingerprint: originalFingerprint,
        occurrence: originalOccurrence,
      });
      effects.counts.set(originalFingerprint, originalOccurrence + 1);
    }
  }
  const previous = effects.restoredPending;
  if (previous?.executionId === executionId) {
    effects.restoredPending = undefined;
    if (previous.fingerprint === fingerprint && approved === undefined) return previous.occurrence;
  }
  // An approved replay reuses the approved row's occurrence, so it claims that row
  // even when this call would have counted differently.
  const occurrence = approved ?? effects.counts.get(fingerprint) ?? 0;
  effects.occurrences.push({ executionId, fingerprint, occurrence });
  effects.counts.set(fingerprint, Math.max(effects.counts.get(fingerprint) ?? 0, occurrence + 1));
  return occurrence;
}

/**
 * Save the runtime's turn with the effect occurrences it assigned, for the next attempt, and the
 * reply built so far, since the next attempt reruns none of the steps behind it.
 */
export async function saveTurnCheckpoint(
  ctx: RunContext,
  checkpoint: string,
  reply?: ReplySnapshot,
  pendingWorkspaceSave?: string,
) {
  const { deps, run, workerId, fence } = ctx;
  const effects = ctx.state.effects;
  const saved = JSON.parse(checkpoint);
  saved.pendingWorkspaceSave = pendingWorkspaceSave;
  saved.effectOccurrences = effects.occurrences;
  saved.ownInstructionsBaseline = ctx.state.ownInstructionsBaseline;
  if (reply) saved.reply = reply;
  if (ctx.tools.routineItems) saved.routineItemsEnabled = true;
  if (ctx.state.routineItemNotes) saved.routineItemNotes = ctx.state.routineItemNotes;
  const blob = ctx.state.locationSecrets
    ? serializeTurnCheckpoint(saved, ctx.state.locationSecrets)
    : JSON.stringify(saved);
  const choice = ctx.state.phoneChoice;
  await saveRunTurnCheckpoint(
    deps.prisma,
    run,
    workerId,
    fence,
    blob,
    choice?.request && (choice.choiceId === null || choice.previous?.length) ? choice : undefined,
  );
  effects.storedTurnCheckpoint = true;
}

export async function persistTurnCheckpoint(ctx: RunContext, executionId?: string) {
  const { deps, run, workerId, fence } = ctx;
  const effects = ctx.state.effects;
  const capture = executionId ? effects.pendingTurnCheckpoints.get(executionId) : undefined;
  if (capture) {
    await saveTurnCheckpoint(ctx, capture(), snapshotReply(ctx.state.reply));
  } else if (effects.storedTurnCheckpoint) {
    // Helper calls have no saved turn. An earlier pause's turn must not resume this one.
    await dropRunTurnCheckpoint(deps.prisma, run, workerId, fence);
    effects.storedTurnCheckpoint = false;
  }
}

/** The calls a saved turn runs when it resumes; none when it cannot be read. */
export function resumingCheckpointCalls(
  turnCheckpoint: string,
  model: { provider: string; id: string },
) {
  try {
    return resumingTurnCheckpointCalls(restoreTurnCheckpoint(turnCheckpoint, model));
  } catch (error) {
    // Restoring it falls back the same way, so the computer check has nothing to wait for.
    getLogger().warn("run.turn_checkpoint_unreadable", { error });
    return [];
  }
}

/**
 * Reserve the effect occurrences a saved turn already assigned, so its pending call claims the
 * same effect when it resumes. Returns undefined when the turn cannot resume with this run's
 * tools or transcript format. A pinned computer-mode turn whose pending tool is not offered
 * right now throws PausedTurnToolsUnavailableError instead, so setup retries it quietly.
 * offlineCalls are pending calls whose device is offline now, which count as not offered.
 */
export function restoreTurnCheckpointEffects(
  ctx: RunContext,
  turnCheckpoint: string,
  model: { provider: string; id: string },
  computerMode?: "main" | "computer",
  offlineCalls?: ReadonlySet<string>,
): string | undefined {
  const effects = ctx.state.effects;
  try {
    const saved = restoreTurnCheckpoint(turnCheckpoint, model);
    // An opted-out run starts fresh so a saved turn cannot bring its item context back.
    if (saved.routineItemsEnabled && !ctx.tools.routineItems) return undefined;
    for (const message of saved.messages) {
      if (message.role !== "toolResult") continue;
      // The saved turn's tool results are outside content this run already read.
      if (toolResultTaintsRun(message.toolName))
        ctx.state.outsideText = appendOutsideText(ctx.state.outsideText, message.content);
    }
    const unresolved = new Set(unresolvedTurnCheckpointCalls(saved.messages));
    const { listed, deferred } = partitionTools(ctx.tools.offered);
    const namedTools = namedAgentTools(listed, deferred, ctx.run.botId);
    const available = new Set(namedTools.map((tool) => tool.name));
    if (computerMode) {
      // Only the authenticated saved role authorizes a runtime transition. Do not
      // add it to the executor's tool table or mask a connector wire-name collision.
      if (
        saved.computerMode?.version !== 1 ||
        saved.computerMode.mode !== computerMode ||
        available.has("enter_computer_mode") ||
        available.has("leave_computer_mode")
      )
        return undefined;
      available.add(computerMode === "main" ? "enter_computer_mode" : "leave_computer_mode");
    }
    const missing = resumingTurnCheckpointCalls(saved).filter(
      (call) => !available.has(call.name) || offlineCalls?.has(call.id),
    );
    if (missing.length) {
      // A transition for the other mode is an invalid checkpoint, not a tool that went offline.
      const transition = missing.some(
        (call) => call.name === "enter_computer_mode" || call.name === "leave_computer_mode",
      );
      if (computerMode && !transition) throw new PausedTurnToolsUnavailableError();
      return undefined;
    }
    if (saved.effectOccurrences) {
      effects.occurrences.push(...saved.effectOccurrences);
      const pendingExecutionId = JSON.stringify([
        "pi-tool",
        "main",
        providerToolCallId(runToolCallIds(saved.messages).provider, saved.pendingToolCallId),
      ]);
      // Provider IDs can repeat in later responses. Only the restored
      // pending call may consume its saved assignment, exactly once.
      effects.restoredPending = saved.effectOccurrences.findLast(
        (entry) => entry.executionId === pendingExecutionId,
      );
      for (const { fingerprint, occurrence } of saved.effectOccurrences) {
        effects.counts.set(
          fingerprint,
          Math.max(effects.counts.get(fingerprint) ?? 0, occurrence + 1),
        );
      }
    } else {
      // Older snapshots have no executor assignments. Retained completed
      // calls still reserve their occurrences before pending calls run.
      for (const message of saved.messages) {
        if (message.role !== "assistant") continue;
        for (const call of message.content) {
          if (call.type !== "toolCall" || unresolved.has(call)) continue;
          const tool = namedTools.find((tool) => tool.name === call.name)?.tool;
          // A code request counts like any tool: each one is its own card.
          const single = tool?.name === "connect_app" || tool?.name === "request_secret";
          if (tool && (!single || call.arguments.oneTimeCode !== undefined))
            nextMutatingEffectOccurrence(
              ctx,
              tool.name,
              call.arguments,
              JSON.stringify(["pi-tool", "main", call.id]),
            );
        }
      }
    }
    // The restored system prompt still carries the instructions it was built from; the
    // baseline must match it, not the current row. Checkpoints without one (older saves)
    // leave it undefined, which refuses own instruction writes in this attempt.
    ctx.state.ownInstructionsBaseline = saved.ownInstructionsBaseline;
    const { reply } = ctx.state;
    restoreReply(reply, saved.reply, ctx.runId);
    if (typeof saved.pendingWorkspaceSave === "string")
      ctx.computer.checkpoint.resume(saved.pendingWorkspaceSave);
    // The first progress event replaces the wait status. The runtime only streams the suffix.
    if (saved.quotaContinuation) reply.pendingProgress = reply.redactor.push(reply.assembled);
    if (ctx.tools.routineItems) {
      ctx.state.routineItemNotes = routineItemNotes.safeParse(saved.routineItemNotes).data;
    }
    return turnCheckpoint;
  } catch (error) {
    if (error instanceof PausedTurnToolsUnavailableError) throw error;
    // Incompatible transcripts use the existing canonical approval replay.
    // Decryption happens earlier and must still fail closed.
    return undefined;
  }
}

/** An old checkpoint can name a phone by label or omit it. Supply the bound id
 * before live input validation, even after dispatch has consumed the approval. */
export async function restorePhoneUsageCall(
  ctx: RunContext,
  turnCheckpoint: string,
  model: { provider: string; id: string },
): Promise<string> {
  const name = PHONE_APP_USAGE_TOOL;
  const approvals = ctx.tools.approvedReplays;
  const approved = approvals.nextToolName();
  const assignment = ctx.state.effects.restoredPending;
  if (
    approved
      ? approved !== name
      : !assignment || !isToolEffectIdempotencyKey(assignment.fingerprint, ctx.runId, name)
  )
    return turnCheckpoint;
  if (!ctx.tools.offered.some((tool) => tool.name === name && !tool.route)) return turnCheckpoint;
  const saved = restoreTurnCheckpoint(turnCheckpoint, model);
  const pending = resumingTurnCheckpointCalls(saved).find(
    (call) => call.id === saved.pendingToolCallId,
  );
  if (!pending || toolTargetName(pending) !== name) return turnCheckpoint;

  let request = approvals.nextRequest();
  if (!approved && assignment) {
    const { fingerprint, occurrence } = assignment;
    const idempotencyKey = occurrence ? `${fingerprint}:${occurrence}` : fingerprint;
    const effect = await ctx.deps.prisma.externalEffect.findUnique({
      where: {
        idempotencyKey,
        runId: ctx.runId,
        spaceId: ctx.run.spaceId,
        kind: name,
        status: { in: ["executing", "completed", "uncertain"] },
      },
      select: { id: true, request: true },
    });
    if (!effect) return turnCheckpoint;
    const bound = readJsonColumn(
      storedPhoneUsage,
      effect.request,
      {
        table: "external_effects",
        column: "request",
        id: effect.id,
      },
      "reject",
    );
    if (toolEffectIdempotencyKey(ctx.runId, name, bound, occurrence) !== idempotencyKey)
      return turnCheckpoint;
    request = bound;
  }
  const args = phoneUsageReplay.parse(request);
  pending.arguments = pending.name === USE_TOOL ? { name, arguments: args } : args;
  return JSON.stringify(saved);
}

/** The group of the chat the run works for, which a helper's own thread does not carry. */
export function conversationGroupId(ctx: Pick<RunContext, "fleetRun" | "thread">): string | null {
  return ctx.fleetRun ? ctx.fleetRun.groupId : ctx.thread.groupId;
}

/**
 * The pages and files a bot reaches in a chat: its own, and its group's when the chat has one.
 * One made in a member's private chat is reached only from that private chat.
 */
export function chatResourceScope(owner: {
  spaceId: string;
  userId: string;
  botId: string;
  groupId: string | null;
  memberUserId: string | null;
}) {
  const { spaceId, userId, botId, groupId, memberUserId } = owner;
  return {
    spaceId,
    userId,
    OR: groupId ? [{ botId }, { groupId }] : [{ botId }],
    AND: [{ OR: [{ memberUserId: null }, ...(memberUserId ? [{ memberUserId }] : [])] }],
  };
}
