import type { AdapterContext } from "../types.js";

/** "member" is one member's private memory with a bot; it needs botId. */
type MemoryDocumentScope = "bot" | "user" | "member";

export interface MemoryReadRequest {
  scope: MemoryDocumentScope;
  botId?: string;
  /** For "member": whose memory. Defaults to the context's user. */
  memberUserId?: string;
  path?: string;
}

export interface MemorySnapshot {
  documents: Array<{
    id: string;
    path: string;
    content: string;
    revision: number;
    updatedAt?: string;
  }>;
}

export interface MemorySearchRequest {
  query: string;
  scope: "bot" | "user" | "all";
  botId?: string;
}

export interface MemorySearchResult {
  path: string;
  snippet: string;
  score: number;
}

export const MEMORY_REVISION_CONFLICT_ERROR =
  "Shared memory changed since it was read. Read the latest version and save again.";

/** A full-document save lost the race to another writer. The caller should read again. */
export class MemoryRevisionConflictError extends Error {
  constructor() {
    super(MEMORY_REVISION_CONFLICT_ERROR);
    this.name = "MemoryRevisionConflictError";
  }
}

export interface MemoryEditContext extends AdapterContext {
  /** A person editing shared bot memory through settings, rather than a run writing its own memory. */
  manualEdit?: boolean;
}

export interface MemoryCommitRequest {
  scope: MemoryDocumentScope;
  botId?: string;
  memberUserId?: string;
  path: string;
  content: string;
  /** When set, commit fails if the live document revision is no longer this value. */
  expectedRevision?: number;
  sourceRunId?: string;
  sourceThreadId?: string;
}

export interface MemoryRemoveRequest {
  /** When set, only this exact document is removed, never a newer one at the same path. */
  id?: string;
  scope: MemoryDocumentScope;
  botId?: string;
  memberUserId?: string;
  path: string;
}

export interface MemoryRevision {
  id: string;
  path: string;
  revision: number;
  content: string;
}

export interface MemoryExportRequest {
  scope: "bot" | "user" | "all";
  botId?: string;
}

export interface MemoryCapabilities {
  search: boolean;
  revisions: boolean;
  markdownPortable: boolean;
}

export type DurableMemoryScope = "isolated" | "shared";

export interface SemanticMemoryCapabilities {
  recall: true;
  save: true;
  purgeHistory: true;
  sharedScope: true;
  /** Recall before every run, not only once thread history is compacted. */
  recallEachRun?: true;
  /** Never recall before a run: the bot recalls only through its memory tools. */
  recallOnRequestOnly?: true;
  /** purgeHistory removes what was learned in a chat by thread, so clearing any chat calls it. */
  purgesByThread?: true;
}

export interface SemanticMemoryResult {
  memory: string;
  score: number;
  updatedAt?: string;
  /** Stable provider id when the backend supports citation / forget. */
  id?: string;
  /** Attribution string preserved from the memory backend. */
  provenance?: string;
  /** Provider entity/namespace the fact was recalled from, when scoped. */
  entity?: string;
  /** Additional outside-source attribution. All semantic recall is derived data, even without this marker. */
  external?: true;
}

export interface SemanticMemoryForgetRequest {
  id: string;
  /** Same scope as recall: providers delete only facts inside these namespaces. */
  scope: DurableMemoryScope;
  botId: string;
  reason?: string;
  /** Entity/namespace from a prior recall citation, when the backend scopes deletes. */
  entity?: string;
}

export type SemanticMemoryResponse<T = void> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: string;
      /** The provider refused the operator's account (key, billing or quota): no retry helps until someone fixes it. */
      accountRefused?: true;
    };

export interface SemanticMemoryRecallRequest {
  query: string;
  /** Automatic context excludes imported sources; explicit reads may include them. */
  includeExternal?: boolean;
  scope: DurableMemoryScope;
  botId: string;
  /** Omit until a thread has compacted history; the provider can then skip that namespace. */
  historyGeneration?: number;
  limit: number;
}

export interface SemanticMemorySaveRequest {
  content: string;
  scope: DurableMemoryScope;
  botId: string;
  source: { kind: "durable" } | { kind: "history"; generation: number };
}

export interface SemanticMemoryPurgeHistoryRequest {
  botId: string;
  threadId: string;
  generations: number[];
}

export interface SemanticMemoryConversationTurn {
  /** Stable across live delivery and the finished turn. */
  messageId?: string;
  role: "user" | "assistant";
  content: string;
  /** ISO 8601. */
  timestamp: string;
  /** Who said it, when not the person or this bot: another bot in a group chat or a bot message. */
  speaker?: string;
}

/**
 * The new messages of one finished turn; earlier turns were sent before. They are data for
 * learning, including replies influenced by outside sources. Recalling the resulting knowledge
 * must preserve derived provenance rather than granting it instruction authority.
 */
export interface SemanticMemoryConversationRequest {
  botId: string;
  botName: string;
  userName: string;
  /** The bot's own chat with its person, or a group chat with other bots. */
  conversation: "direct" | "group";
  /** The bot's effective memory scope; shared also pools the turn with the Space's other bots. */
  scope: DurableMemoryScope;
  threadId: string;
  /** Thread history generation; purgeHistory with this threadId and generation removes it. */
  generation: number;
  runId: string;
  turns: SemanticMemoryConversationTurn[];
}

/** Only tool names and outcomes leave the runtime, never their arguments or results. */
export interface MemoryToolStep {
  id: string;
  name: string;
  failed: boolean;
}

export interface LiveMemoryRequest {
  botId: string;
  threadId: string;
  generation: number;
  runId: string;
  message?: SemanticMemoryConversationTurn;
  tools: MemoryToolStep[];
  acknowledged: number;
}

/** Reflects over the durable memory the bot can write to in this scope. */
export interface SemanticMemoryReflectRequest {
  query: string;
  botId: string;
  scope: DurableMemoryScope;
}
