export type MemoryEntryScope = "bot" | "user";
export type MemorySearchScope = MemoryEntryScope | "shared" | "all";
export type MemoryEntryKind = "profile" | "log";
export type MemoryEntryTier = "hot" | "cold" | "archived";
export type MemoryImportanceLevel = "critical" | "normal" | "low";

export interface MemoryEntryRecord {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  scope: MemoryEntryScope;
  documentPath: string;
  authorBotId: string | null;
  kind: MemoryEntryKind;
  tier: MemoryEntryTier;
  shortId: string;
  topic: string;
  content: string;
  savedDate: string | null;
  expiresAt: string | null;
  endsWhen: string | null;
  importance: number;
  hitCount: number;
  lastUsedAt: Date | null;
  supersededById: string | null;
  sourceRunId: string | null;
  sourceThreadId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type MemoryOperation =
  | {
      action: "add";
      content: string;
      topic?: string;
      kind?: MemoryEntryKind;
      importance?: MemoryImportanceLevel;
      until?: string;
    }
  | {
      action: "replace";
      id?: string;
      old_text?: string;
      content: string;
      topic?: string;
      kind?: MemoryEntryKind;
      importance?: MemoryImportanceLevel;
      until?: string;
    }
  | {
      action: "remove";
      id?: string;
      old_text?: string;
    };

export interface MemorySearchOptions {
  spaceId: string;
  botId: string;
  query?: string;
  topic?: string;
  scope?: MemorySearchScope;
  limit?: number;
  includeSuperseded?: boolean;
}

export interface MemorySearchHit {
  entry: MemoryEntryRecord;
  score: number;
  archived: boolean;
  expiresAt: string | null;
  endsWhen: string | null;
}

export interface ColdTopicSummary {
  topic: string;
  count: number;
}

export interface MemorySearchResponse {
  hits: MemorySearchHit[];
  coldTopics: ColdTopicSummary[];
  totalColdCount: number;
}

export interface PromptMemoryDocSection {
  path: string;
  scope: MemoryEntryScope;
  entries: MemoryEntryRecord[];
  bytes: number;
  revision: number;
  updatedAt: string;
}

export interface PromptMemorySnapshot {
  botL1: MemoryEntryRecord[];
  botL1Bytes: number;
  botL1Revision: number;
  botL2: MemoryEntryRecord[];
  botL2Bytes: number;
  botL2Revision: number;
  otherBotDocs: PromptMemoryDocSection[];
  sharedL1: MemoryEntryRecord[];
  sharedL1Bytes: number;
  sharedL1Revision: number;
  otherSharedDocs: PromptMemoryDocSection[];
  seenEntryIds: string[];
  coldTopics: ColdTopicSummary[];
  totalColdCount: number;
}

export interface ApplyEntriesOptions {
  spaceId: string;
  userId: string;
  botId: string;
  scope: MemoryEntryScope;
  documentPath?: string;
  operations: readonly MemoryOperation[];
  today: string;
  endedBefore?: string;
  now?: Date;
  seenEntryIds?: ReadonlySet<string> | readonly string[];
  sourceRunId?: string;
  sourceThreadId?: string;
  maxL1Bytes?: number;
  maxL2Bytes?: number;
  maxL2Count?: number;
}

export type ApplyEntriesResult =
  | {
      ok: true;
      created: MemoryEntryRecord[];
      replaced: Array<{ previous: MemoryEntryRecord; current: MemoryEntryRecord }>;
      removed: MemoryEntryRecord[];
      demoted: MemoryEntryRecord[];
      archived: MemoryEntryRecord[];
      addedSeenEntryIds: string[];
      /** Contents from duplicate add operations that remained active unchanged. */
      alreadySaved?: string[];
    }
  | {
      ok: false;
      error: string;
      closestEntries?: string[];
    };
