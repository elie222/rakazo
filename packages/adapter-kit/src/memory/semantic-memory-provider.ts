import type { AdapterContext, AdapterDescriptor } from "../types.js";
import type {
  SemanticMemoryCapabilities,
  SemanticMemoryConversationRequest,
  SemanticMemoryConversationTurn,
  SemanticMemoryForgetRequest,
  SemanticMemoryPurgeHistoryRequest,
  SemanticMemoryRecallRequest,
  SemanticMemoryReflectRequest,
  SemanticMemoryResponse,
  SemanticMemoryResult,
  SemanticMemorySaveRequest,
} from "./memory.js";

export interface LiveMemoryBatch {
  sourceMessageId: string;
  /** Total tools submitted for this request, including this batch. */
  toolCount: number;
  botId: string;
  threadId: string;
  generation: number;
  prompt?: SemanticMemoryConversationTurn;
  tools: { id: string; name: string; failed: boolean; excerpt?: string }[];
  acknowledged?: number;
}

export interface LiveMemoryUpdate {
  notes: LiveMemoryNote[];
  /** Expired suggestions can be retired without showing them to the model. */
  discardedThrough?: number;
}

export interface LiveMemoryNote {
  sequence: number;
  memory: string;
  provenance?: string;
}

/** Optional semantic memory. Durable Markdown memory remains owned by MemoryStore. */
export interface SemanticMemoryProvider {
  readonly indexNotes?: boolean;
  /** Stores conversation messages directly, so compaction must not save or purge summaries here. */
  readonly conversationStorage?: "turn" | "session";
  /** Required by retainConversation: an opaque version that changes with endpoint or credentials. */
  readonly connectionIdentity?: string;
  /** Nonblocking hints from a persistent conversation. Only the owner’s direct chat is eligible. */
  readonly live?: {
    toolExcerpts: boolean;
    append(
      batch: LiveMemoryBatch,
      context: AdapterContext,
    ): Promise<SemanticMemoryResponse<LiveMemoryUpdate>>;
  };
  describe(): AdapterDescriptor<SemanticMemoryCapabilities>;
  recall(
    request: SemanticMemoryRecallRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<SemanticMemoryResult[]>>;
  save(
    request: SemanticMemorySaveRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse>;
  /** A service with in-flight extraction can request a second cleanup after a successful delete. */
  purgeHistory(
    request: SemanticMemoryPurgeHistoryRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse & { recheck?: true }>;
  /** Optional durable forget. Providers without a forget verb omit this. */
  forget?(
    request: SemanticMemoryForgetRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ id: string; expired: boolean; reason: string | null }>>;
  /**
   * Optional: learn from one finished turn of a bot's conversation. Resolves once the turn is
   * submitted. `pending` is an opaque token while the provider is still storing it: poll
   * `retainedConversationSettled` with it until settled, so a purgeHistory after that removes the
   * turn. A provider that can return `pending` must implement `retainedConversationSettled`.
   */
  retainConversation?(
    request: SemanticMemoryConversationRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ pending?: string }>>;
  /** Optional: whether a turn `retainConversation` answered with `pending` is stored now. */
  retainedConversationSettled?(
    pending: string,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ settled: boolean }>>;
  /** Optional: answer a question by reasoning over the bot's memory. */
  reflect?(
    request: SemanticMemoryReflectRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<string>>;
}
