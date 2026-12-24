import type { AdapterContext, AdapterDescriptor } from "../types.js";
import type {
  SemanticMemoryCapabilities,
  SemanticMemoryConversationRequest,
  SemanticMemoryForgetRequest,
  SemanticMemoryPurgeHistoryRequest,
  SemanticMemoryRecallRequest,
  SemanticMemoryReflectRequest,
  SemanticMemoryResponse,
  SemanticMemoryResult,
  SemanticMemorySaveRequest,
} from "./memory.js";

export interface MemoryCheckInput {
  request: string;
  tools: { name: string; failed: boolean }[];
}

/** Optional semantic memory. Durable Markdown memory remains owned by MemoryStore. */
export interface SemanticMemoryProvider {
  readonly indexNotes?: boolean;
  /** Stores conversation messages directly, so compaction must not save or purge summaries here. */
  readonly conversationStorage?: "turn" | "session";
  /** Required by retainConversation: an opaque version that changes with endpoint or credentials. */
  readonly connectionIdentity?: string;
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
  /** Omit input to collect a pending result. Null means the service does not support checks. */
  checkWork?(
    id: string,
    botId: string,
    input: MemoryCheckInput | undefined,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ note?: string; checking: boolean } | null>>;
  clearWorkCheck?(
    id: string,
    botId: string,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse>;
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
