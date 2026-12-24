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

/** Optional semantic memory. Durable Markdown memory remains owned by MemoryStore. */
export interface SemanticMemoryProvider {
  readonly indexNotes?: boolean;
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
  purgeHistory(
    request: SemanticMemoryPurgeHistoryRequest,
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
