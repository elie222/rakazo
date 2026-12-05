import type {
  MemoryEntryKind,
  MemoryEntryRecord,
  MemoryEntryScope,
  MemoryEntryTier,
  MemoryImportanceLevel,
} from "../entries/types.js";

export type DreamScope = MemoryEntryScope;
export type DreamRunStatus = "applied" | "noop" | "rejected" | "failed" | "reverted";
export type DreamTriggerReason = "nightly" | "emergency_capacity" | "manual" | "eval";
export type DreamSharedSignalKind = "resolved" | "contradicted" | "update";
export type DreamScratchpadResolutionStatus = "done" | "parked";

export interface DreamSharedSignal {
  targetShortId: string;
  kind: DreamSharedSignalKind;
  evidence: string;
  observedDate: string;
}

export interface DreamPendingSharedSignal extends DreamSharedSignal {
  runId: string;
  sourceBotId: string | null;
  createdAt: Date;
}

export type DreamOperation =
  | {
      op: "add";
      scope?: DreamScope;
      kind?: MemoryEntryKind;
      topic?: string;
      content: string;
      importance?: MemoryImportanceLevel;
      until?: string;
      tier?: Extract<MemoryEntryTier, "hot" | "cold">;
    }
  | {
      op: "supersede";
      scope?: DreamScope;
      targetShortIds: string[];
      kind?: MemoryEntryKind;
      topic?: string;
      content: string;
      importance?: MemoryImportanceLevel;
      until?: string;
      clearUntil?: boolean;
      tier?: Extract<MemoryEntryTier, "hot" | "cold">;
    }
  | {
      op: "retopic";
      scope?: DreamScope;
      shortIds: string[];
      topic: string;
    }
  | {
      op: "promote";
      scope?: DreamScope;
      shortId: string;
    }
  | {
      op: "demote";
      scope?: DreamScope;
      shortId: string;
      reason?: string;
    }
  | {
      op: "archive";
      scope?: DreamScope;
      shortId: string;
      reason: string;
    }
  | {
      op: "resolve_scratchpad";
      id: string;
      status: DreamScratchpadResolutionStatus;
      note?: string;
    };

export interface DreamPlan {
  operations: DreamOperation[];
  sharedSignals: DreamSharedSignal[];
}

export type DreamRunStats = {
  added: number;
  superseded: number;
  promoted: number;
  demoted: number;
  archived: number;
  retopicked: number;
  scratchpadResolved: number;
  signalsEmitted: number;
  signalsConsumed: number;
};

export type DreamRevisions = Record<string, number>;

export interface DreamSnapshotEntry {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  scope: DreamScope;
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
  lastUsedAt: string | null;
  supersededById: string | null;
  sourceRunId: string | null;
  sourceThreadId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DreamSnapshotScratchpadItem {
  id: string;
  title: string;
  status: string;
  notes: string;
  updatedAt: string;
}

export interface DreamSnapshot {
  committedAt: string;
  operations: DreamOperation[];
  createdEntryIds: string[];
  createdEntries: DreamSnapshotEntry[];
  previousEntries: DreamSnapshotEntry[];
  previousScratchpadItems: DreamSnapshotScratchpadItem[];
  consumedSignalRunIds: string[];
  postUpdatedAt?: Record<string, string>;
}

export interface DreamScratchpadSummary {
  id: string;
  title: string;
  status: string;
  notes: string;
  updatedAt: Date;
}

export interface DreamPromptPair {
  system: string;
  user: string;
}

export interface DreamMemoryEntrySummary {
  entry: MemoryEntryRecord;
}
