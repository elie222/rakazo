import type {
  CodeModeActivity,
  CacheCapabilities as ConnectionCacheCapabilities,
  HistoryToolStep,
  ModelApiProtocol,
  ThinkingLevel,
} from "@rakazo/contracts";
import type { ConnectorRoute, ConnectorTool } from "./connectors.js";

/**
 * In-process OAuth material for a single agent run. Not part of any RPC or
 * persisted contract. Extra provider fields such as `accountId` are copied
 * through at runtime.
 */
export interface AgentModelOAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
}

/**
 * Why a stored OAuth credential is being dropped. `terminal-refresh-failure`
 * means the provider permanently rejected the refresh token; `account-changed`
 * means a refreshed token belongs to a different account than the stored one.
 */
export type ModelCredentialRetireReason = "terminal-refresh-failure" | "account-changed";

/**
 * Identity of the stored credential material whose refresh attempt triggered
 * retirement. Implementations compare access, refresh, and expiry to the secret
 * still on the credential row so a concurrently persisted newer credential —
 * same row rewritten by a successful refresh, or a reconnect — is not deleted
 * by the stale failure.
 */
export interface ModelCredentialFailedState {
  access: string;
  refresh: string;
  expires: number;
}

export type AgentToolResultContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" | "image/jpeg" };

/** A provider-neutral tool result an agent runtime can forward without flattening images. */
export interface AgentToolExecutionResult {
  kind: "agent_tool_result";
  content: AgentToolResultContent[];
  details: unknown;
}

/** Hooks for a tool call that can report output before it returns. */
export interface AgentToolExecutionObserver {
  /** The connector tool a catalog call actually ran or replayed. */
  onConnectorToolResolved?: (name: string) => void;
  /**
   * A shell command has already produced output and is still running.
   * Resolves with the final redacted result when the process exits.
   */
  onShellStillRunning?: (
    completion: Promise<{ stdout: string; stderr: string; code: number }>,
  ) => void;
}

/** Ephemeral completion data for audit hooks; result contents must be redacted before persistence. */
export interface AgentToolCompletion {
  name: string;
  executionId: string;
  durationMs: number;
  result?: unknown;
  error?: unknown;
  paused?: boolean;
}

export interface AgentInputImage {
  name: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  data: Uint8Array;
}

export interface AgentSteeringMessage {
  id: string;
  messageId: string;
  text: string;
  /**
   * Who sent it. Only the run's own person ("user") is framed as a message to answer; anything
   * else, or no origin, is passed on as a neutral note.
   */
  origin?: "user" | "member" | "messaging" | "webhook" | "routine";
  /** Persisted history text before attachment paths are appended. */
  historyText?: string;
  images?: AgentInputImage[];
  /** Server verified legacy attachment bytes remain available to file tools. */
  imageFileFallback?: boolean;
}

/** Adapter-supplied cache policy metadata; absent fields mean unknown. */
export type CacheCapabilities = ConnectionCacheCapabilities;

/** Who pays for a model call: the user's subscription or key, the deployment, or its credits. */
export type ModelBilling =
  | "subscription"
  | "api_key"
  | "custom_endpoint"
  | "organization"
  | "credits"
  | "deployment";

export interface AgentRunModel {
  /** Server-side spending authorization, carried with the resolved credential. */
  callObserver?: ModelCallObserver;
  billing?: ModelBilling;
  cacheCapabilities?: CacheCapabilities;
  provider: string;
  id: string;
  /** Opaque id of the stored connection serving it, so a model can fall back to another account. */
  connectionId?: string;
  /** Resolved from an owner-checked CLI credential by the server. */
  cliProfile?: { ownerId: string; profileId: string; secretId: string; catalogVersion?: string };
  /** The bot explicitly chose this personal connection, disabling account backups. */
  fixedPersonalConnection?: boolean;
  apiKey?: string;
  /** Cloudflare account id stored with a gateway BYOK credential. */
  accountId?: string;
  /** Cloudflare AI Gateway id stored with a gateway BYOK credential. */
  gatewayId?: string;
  projectId?: string;
  region?: string;
  /** Route only to endpoints that keep no prompts or replies, where the provider offers it. */
  zeroDataRetention?: boolean;
  /** OpenAI cyber access program to request on the Responses API payload (e.g. Daybreak). */
  cyberAccessProgram?: "standard" | "daybreak_blue" | "daybreak_red";
  baseUrl?: string;
  apiProtocol?: ModelApiProtocol;
  headers?: Record<string, string>;
  /** The connection owner may reach a private or loopback `baseUrl`; absent means deny. */
  allowPrivateEndpoint?: boolean;
  /** Whether this custom connection accepts standard reasoning_effort. */
  reasoning?: boolean;
  /** Efforts reported by this connection for the selected model. */
  thinkingLevels?: ThinkingLevel[];
  /** Whether this custom connection accepts image input. */
  acceptsImages?: boolean;
  /** Maximum number of image inputs the model connection accepts in one request. */
  maxImagesPerPrompt?: number;
  /** Maximum completion tokens sent to the model endpoint. */
  maxTokens?: number;
  /** Generic connection context window, overriding catalog limits when configured. */
  contextWindow?: number;
  /** Live provider token pricing (USD per 1M tokens) for compatible endpoints. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Preferred thinking effort for reasoning models; clamped to the model’s supported set. */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  /** In-process OAuth credential from the encrypted store for this run. */
  oauth?: {
    credential: AgentModelOAuthCredential;
    persist?: (credential: AgentModelOAuthCredential) => Promise<void>;
    /**
     * Refreshes the stored credential under the lock every refresh of it shares,
     * calling `refresh` on the stored copy only if no other refresh already rotated it.
     */
    refresh?: (
      held: AgentModelOAuthCredential,
      refresh: (
        stored: AgentModelOAuthCredential,
        signal: AbortSignal,
      ) => Promise<AgentModelOAuthCredential | undefined>,
      options?: { rejectedAccessToken?: string },
    ) => Promise<AgentModelOAuthCredential>;
    /** Drop the stored credential after a terminal provider rejection. */
    retire?: (
      reason: ModelCredentialRetireReason,
      detail?: string,
      failed?: ModelCredentialFailedState,
    ) => Promise<boolean | undefined>;
  };
}

export type AgentContextStrategy = "current" | "retrieval" | "snapshots" | "cache-aware";
export const DEFAULT_CONTEXT_STRATEGY: AgentContextStrategy = "retrieval";

export interface AgentRunRequest {
  /** Identifies the live attempt for dispatch checks after runtime initialization. */
  runLease?: { owner: string; fence: number };
  /** Server-authorized resource for model work performed outside a persisted chat run. */
  auxiliaryResource?:
    | { kind: "speechSummary" | "meeting"; requesterId: string; spaceId: string }
    | { kind: "compaction"; requesterId: string; spaceId: string; sourceRunId?: string }
    | { kind: "pageRevision"; requestId: string };
  onResponseStage?: (
    stage:
      | "context_ready"
      | "model_request"
      | "prompt_version_ready"
      | "steering_start"
      | "steering_done"
      | "pi_prepared"
      | "model_fetch"
      | "first_delta"
      | "first_text"
      | "runtime_done"
      | "checkpoint_start"
      | "checkpoint_done",
  ) => void;
  recordCodeMode?: (entry: CodeModeActivity) => Promise<void>;
  routineScript?: {
    code?: string;
    connectorTools?: Record<string, string>;
    save: (code: string, connectorTools?: Record<string, string>) => void;
  };
  /** Awaited producer-side accounting, independent of event-consumer cancellation. */
  onUsage?: (event: Extract<AgentRuntimeEvent, { type: "usage" }>) => void | Promise<void>;
  contextStrategy?: AgentContextStrategy;
  /** Assembly already selected recent owner turns and routine results for this history. */
  recentRoutineHistory?: boolean;
  /** The selected history excludes other delivery groups. Never resume their shared chat session. */
  isolateSession?: boolean;
  /** Input tokens each model call stays under when that is less than the model's window. */
  contextBudgetTokens?: number;
  /** Tool calls after which the run is told to finish with what it has; later calls are refused. */
  wrapUpAfterToolCalls?: number;
  /**
   * MCP servers that must return tool results whole. Direct tools match `slugs`
   * (`mcp__<slug>__<tool>`); catalog calls match `ids` (`<server id>:<tool>`).
   */
  verbatimMcpServers?: { ids: readonly string[]; slugs: readonly string[] };
  /** Exclusive workflow cost bucket; retrieval tool turns are detected for answer calls. */
  usageOperationKind?: UsageOperationKind;
  /** Distinguishes user turns from automatic work in cache measurements. */
  userTriggered?: boolean;
  /** A standalone request to compact the live session, before adding turn context. */
  compactSession?: boolean;
  botId: string;
  threadId: string;
  runId: string;
  routineId?: string | null;
  sourceMessageId?: string | null;
  prompt: string;
  /**
   * Group threads and shared spaces: the label the model sees on the prompt, the same as on
   * history ("User", or the person's name in a space several people share).
   */
  promptSpeaker?: string;
  instructions: string;
  /**
   * Character length of the leading shared-platform prefix of `instructions`, before per-bot,
   * per-space and per-chat blocks. Providers with explicit cache breakpoints can mark this
   * boundary so the shared prefix stays warm across users.
   */
  staticInstructionsLength?: number;
  /** Fingerprints of dynamic instructions for cache diagnostics. Never sent to the model. */
  instructionDigests?: Record<string, string>;
  /**
   * Request 1-hour Anthropic prompt-cache retention when the model supports it and the
   * connection has not set an explicit retention mode (for routines whose next run is 6–55m away).
   */
  preferLongAnthropicCache?: boolean;
  /** Verified visible-history prefix hint (digests only) for non-tool-replaying runs. */
  visibleTurnCache?: string;
  /** Called with a visible-history prefix hint after a non-tool-replaying run finishes. */
  onVisibleTurnCache?: (hint: string) => void;
  history: Array<{
    id?: string;
    createdAt?: string;
    role: "user" | "assistant" | "system";
    content: string;
    /**
     * Who wrote this message when it is neither this bot nor the human of a personal direct chat:
     * another bot's current name, or the person: "User", or their name in a space several people
     * share. The runtime shows such a message to the model as a user turn that starts with
     * "[speaker]: ".
     */
    speaker?: string;
    /**
     * This bot's own reply in order, its tool steps apart from its text, set when it used
     * tools. A runtime that can replay tool calls reads it instead of `content`.
     */
    segments?: Array<{ text: string } | { steps: HistoryToolStep[] }>;
    /** Images attached to this message, hydrated only for recent user turns. */
    images?: AgentInputImage[];
    /**
     * On this bot's own reply: the `transcript` its turn's `done` event carried. A runtime that
     * wrote it replays the turn from it, so the request starts as the earlier one did.
     */
    transcript?: string;
    /** Groups a stored reply with its own progress, approvals and published tool outputs. */
    turn?: { runId: string; kind: "reply" | "progress" | "approval" | "outbound" };
  }>;
  currentTurnImages?: AgentInputImage[];
  loadTurnMedia?: (
    mimeTypes: readonly string[],
  ) => Promise<Array<{ mimeType: string; data: Uint8Array }>>;
  /** A confirmed image belongs to this run, including a resumed waiting-input reply. */
  currentRunRequiresImageInput?: boolean;
  /** Server verified legacy attachment bytes remain available to file tools. */
  currentTurnImageFileFallback?: boolean;
  tools: ConnectorTool[];
  /** Why each built-in tool this run was not offered is unavailable, keyed by tool name. */
  unavailableToolReasons?: Readonly<Record<string, string>>;
  model: AgentRunModel;
  /** Optional explicitly authenticated vision target for same-run computer mode. */
  computerModel?: AgentRunModel;
  /** Ordered backups. Thinking effort here is an explicit choice, separate from connection defaults. */
  fallbackModels?: Array<Pick<AgentRunModel, "provider" | "id" | "connectionId" | "thinkingLevel">>;
  /** Resolve one configured backup lazily so healthy primary turns do no extra auth work. */
  resolveFallbackModel?: (
    provider: string,
    modelId: string,
    connectionId?: string,
  ) => Promise<AgentRunModel>;
  /** Persist the selected backup against the active run lease before requesting it. */
  /** `computerMode` is set when the switch enters computer mode rather than changing the run's model. */
  onModelChange?: (provider: string, modelId: string, computerMode?: boolean) => Promise<void>;
  /** Resolve an explicitly requested helper model within the active user and space scope. */
  resolveModel?: (provider: string, modelId: string) => Promise<AgentRunModel>;
  resumeFromCheckpoint?: string;
  /** Opaque runtime transcript, persisted only on the server. */
  turnCheckpoint?: string;
  /** Cheap per-call capture; serialize only when persisting that call’s human pause. */
  onCheckpoint?: (capture: () => string, executionId: string) => Promise<void>;
  /** Save completed steps before the next model request, without handing back the run. */
  checkpointSteps?: boolean;
  /**
   * Aborts when the process running the turn begins to stop. A runtime that supports it ends
   * the turn at its next step boundary with a `yielded` event instead of starting another model
   * call; one that does not keeps going until the turn ends or `signal` aborts.
   */
  yieldSignal?: AbortSignal;
  allowQuotaWait?: boolean;
  /** Human answer or takeover outcome for the pending interaction. Never secret input. */
  resumeToolResult?: {
    content: Array<{ type: "text"; text: string }>;
    /** History rows fully represented by the restored turn and its human answer. */
    historyMessageIds?: string[];
  };
  script?: ScriptedTurn[];
  /**
   * FYI bot-message wakes and scheduled routines may finish with no text.
   * When set, skip synthetic empty-turn fallbacks (including after tools).
   */
  allowSilentEmpty?: boolean;
  /** Contextual fallback when a non-silent run produces no written response. */
  emptyResponseText?: string;
  executeTool?: (
    name: string,
    args: Record<string, unknown>,
    executionId: string,
    route?: ConnectorRoute,
    observer?: AgentToolExecutionObserver,
  ) => Promise<unknown>;
  /**
   * Finds tools, apps and services this run does not list, for find_tool: by words, or by the
   * exact names. Results include unavailable sources. Only shown hits mark outside content as read.
   */
  searchTools?: (request: ToolSearchRequest) => Promise<ToolSearchResult>;
  /** Optional session observer. Notes are untrusted context, never a request for another turn. */
  liveMemory?: {
    afterTools(tools: { id: string; name: string; failed: boolean; text: () => string }[]): void;
    take(): string | undefined;
    close(): void;
  };
  /** Called after a tool returns; implementations must not persist raw result contents. */
  onToolCompleted?: (completion: AgentToolCompletion) => Promise<void> | void;
  /**
   * Called before `done` with an opaque record of the turn as the model was sent it and answered.
   * Stored with the reply and handed back as that reply's history `transcript`, never shown.
   */
  onTranscript?: (transcript: string) => void;
  /** Atomically claim durable user steering at the runtime's next safe turn boundary. */
  claimSteering?: (seenIds: string[]) => Promise<AgentSteeringMessage[]>;
  /**
   * Known run secret values, live for the run. The runtime redacts them from a tool
   * argument that is kept outside the tool call itself (the ask card's detail) before
   * any copy of it is stored, recorded or replayed.
   */
  secrets?: readonly string[];
}

export type ToolSearchRequest =
  /** `alongside`: hits the caller found itself, ranked together with these into one list. */
  ({ query: string; limit: number; alongside?: ToolSearchHit[] } | { ids: string[] }) & {
    source?: "paid_services";
  };

export interface ToolSearchResult {
  hits: ToolSearchHit[];
  unavailableSources?: string[];
}

/**
 * One thing find_tool found. `next` is the tool the model calls for it: use_tool runs it with
 * `id` as the name, connect_app shows the card that connects app `id`, service_call runs paid
 * service `id`, and add_mcp_server proposes adding a first-party remote MCP server at `id`.
 */
export interface ToolSearchHit {
  id: string;
  name: string;
  description: string;
  next: "use_tool" | "connect_app" | "service_call" | "add_mcp_server";
  /** The requested name, when a catalog resolved it to a different canonical ID. */
  matchedName?: string;
  /** Its arguments, for a hit use_tool runs. */
  inputSchema?: Record<string, unknown>;
  /** Whatever else the next step needs, such as a paid service's price and params. */
  details?: Record<string, unknown>;
  /** The connector that runs it, for a hit use_tool runs. Never shown to the model. */
  connectorId?: string;
}

export interface ScriptedTurn {
  assistant?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  ask?: { text: string; detail?: string; actions?: Array<{ id: string; label: string }> };
  takeover?: { reason: string };
  files?: Array<{ path: string; content: string }>;
  memory?: Array<{ scope: "bot" | "user"; path: string; content: string }>;
  complete?: boolean;
}

/** Provider-neutral per-call measurements. Null means unavailable, never free/zero.
 * Input excludes cache buckets. Reasoning is already included in output.
 */
export interface AgentUsage {
  providerRequestId?: string | null;
  operationKind?: UsageOperationKind;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cacheWrite1hTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  costSource?: string | null;
  pricingVersion?: string | null;
  pricingSnapshot?: Record<string, unknown> | null;
  usageSource?: string | null;
  /** Our own count for a call that reached the provider but ended without a reported cost,
   * deliberately low. `ifStopped` is a full count for an aborted call, priced at full rates when
   * the user stopped its run, so stopping a call is never a discount.
   */
  countedTokens?: {
    inputTokens: number;
    outputTokens: number;
    ifStopped?: { inputTokens: number; outputTokens: number };
  } | null;
}

export type UsageOperationKind = "answer" | "setup" | "retrieval" | "subagent" | "compaction";

export interface ModelCallObserver {
  beforeCall(call: {
    callId?: string;
    runId?: string;
    operationKind?: UsageOperationKind;
    provider: string;
    modelId: string;
    inputTokensEstimate: number;
    /** Null when the protocol cannot enforce an output bound. */
    maxOutputTokens: number | null;
    /** Conservative dollar bound from the resolved model pricing; absent means unknown. */
    maxCostUsd?: number;
    /** Explicit adapter-known write bucket required by this request, not a billing prediction. */
    cacheWriteRetention?: "1h";
  }): string | Promise<string>;
  afterCall(
    reservationId: string,
    /** Null proves the call did not start; uncertain dispatched usage needs an explicit receipt. */
    usage: AgentUsage | null,
  ): void | AgentUsage | Promise<void> | Promise<AgentUsage | undefined>;
  onRequestId?(reservationId: string, providerRequestId: string): void | Promise<void>;
}

export type AgentRuntimeEvent =
  | { type: "text"; text: string }
  /** Explicit provider reasoning lifecycle only; never contains reasoning text. */
  | { type: "thinking"; active: boolean }
  /** Streamed provider reasoning text for live display; never persisted. */
  | { type: "thinking_delta"; text: string }
  /** A new assistant message starts; its text does not continue the previous text. */
  | { type: "turn" }
  /** Messages sent while the bot worked were handed to the model before this turn. */
  | {
      type: "steered";
      /** At least one came from the run's own person, in the app or a connected chat. */
      fromRunUser: boolean;
    }
  | {
      type: "progress";
      text: string;
      /** Provider-generated tool status rather than assistant-authored narration. */
      activity?: true;
      modelRetry?: true;
    }
  | {
      type: "tool";
      name: string;
      args: Record<string, unknown>;
      executionId: string;
      /** The model reached this deferred built-in through use_tool. */
      viaUseTool?: boolean;
      /** Recorded for activity and approvals, never replayed as a direct call. */
      viaCodeMode?: boolean;
      /** Which model response made the call; calls from one response share it. */
      response?: number;
    }
  | {
      type: "ask";
      executionId?: string;
      text: string;
      detail?: string;
      detailMarkdown?: true;
      multiple?: true;
      actions?: Array<{ id: string; label: string }>;
    }
  | { type: "takeover"; reason: string; executionId?: string }
  | ({
      type: "usage";
      /** Producer-side onUsage completed; consumers must not account it again. */
      accounted?: boolean;
      provider: string;
      model: string;
      callId?: string;
      operationKind?: UsageOperationKind;
      agentId?: string;
      billing?: ModelBilling;
    } & AgentUsage)
  /** Acknowledge a requested step checkpoint once the save attempt finishes. */
  | { type: "checkpoint"; blob: string; resume?: () => void }
  /**
   * The turn reached a step boundary after `yieldSignal` aborted. Every step so far is in
   * `checkpoint`; a run resumed with it as `turnCheckpoint` continues with the next model call.
   * The consumer calls `answer(true)` once it saved the turn and handed the run back, and the
   * turn ends; `answer(false)` keeps the turn going here.
   */
  | { type: "yielded"; retryAt?: number; checkpoint: string; answer: (handedBack: boolean) => void }
  | {
      type: "subagent";
      agentId: string;
      name: string;
      task: string;
      status: "running" | "completed" | "failed";
      progress?: string;
      result?: string;
    }
  | { type: "done"; text?: string };

export interface AgentRuntimeCapabilities {
  liveMemory?: boolean;
  streaming: boolean;
  compaction: boolean;
  tools: boolean;
  scripted: boolean;
}

/** Optional provider adapter for recovering authoritative cost after an interrupted call. */
export interface ModelUsageLookup {
  provider: string;
  lookupUsage(providerRequestId: string): Promise<AgentUsage | null>;
}
