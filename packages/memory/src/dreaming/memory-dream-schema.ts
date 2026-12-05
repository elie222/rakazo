import * as z from "zod";
import {
  DREAM_MAX_ENTRY_CONTENT_CHARS,
  DREAM_MAX_REASON_CHARS,
  DREAM_MAX_SCRATCHPAD_NOTE_CHARS,
} from "./memory-dream-constants.js";
import type {
  DreamOperation,
  DreamPlan,
  DreamRevisions,
  DreamRunStats,
  DreamSharedSignal,
  DreamSnapshot,
  DreamSnapshotEntry,
  DreamSnapshotScratchpadItem,
} from "./types.js";

const DreamScopeSchema = z.enum(["bot", "user"]);
const DreamEntryKindSchema = z.enum(["profile", "log"]);
const DreamWritableTierSchema = z.enum(["hot", "cold"]);
const DreamImportanceSchema = z.enum(["critical", "normal", "low"]);

export const DreamSharedSignalSchema: z.ZodType<DreamSharedSignal> = z
  .object({
    targetShortId: z.string().min(1),
    kind: z.enum(["resolved", "contradicted", "update"]),
    evidence: z.string(),
    observedDate: z.string(),
  })
  .strict();

export const DreamSharedSignalsSchema: z.ZodType<DreamSharedSignal[]> =
  z.array(DreamSharedSignalSchema);

const DreamAddOpSchema = z
  .object({
    op: z.literal("add"),
    scope: DreamScopeSchema.optional(),
    kind: DreamEntryKindSchema.optional(),
    topic: z.string().optional(),
    content: z.string().max(DREAM_MAX_ENTRY_CONTENT_CHARS),
    importance: DreamImportanceSchema.optional(),
    until: z.string().optional(),
    tier: DreamWritableTierSchema.optional(),
  })
  .strict();

const DreamSupersedeOpSchema = z
  .object({
    op: z.literal("supersede"),
    scope: DreamScopeSchema.optional(),
    targetShortIds: z.array(z.string().min(1)).min(1),
    kind: DreamEntryKindSchema.optional(),
    topic: z.string().optional(),
    content: z.string().max(DREAM_MAX_ENTRY_CONTENT_CHARS),
    importance: DreamImportanceSchema.optional(),
    until: z.string().optional(),
    clearUntil: z.boolean().optional(),
    tier: DreamWritableTierSchema.optional(),
  })
  .strict();

const DreamRetopicOpSchema = z
  .object({
    op: z.literal("retopic"),
    scope: DreamScopeSchema.optional(),
    shortIds: z.array(z.string().min(1)).min(1),
    topic: z.string().min(1),
  })
  .strict();

const DreamPromoteOpSchema = z
  .object({
    op: z.literal("promote"),
    scope: DreamScopeSchema.optional(),
    shortId: z.string().min(1),
  })
  .strict();

const DreamDemoteOpSchema = z
  .object({
    op: z.literal("demote"),
    scope: DreamScopeSchema.optional(),
    shortId: z.string().min(1),
    reason: z.string().max(DREAM_MAX_REASON_CHARS).optional(),
  })
  .strict();

const DreamArchiveOpSchema = z
  .object({
    op: z.literal("archive"),
    scope: DreamScopeSchema.optional(),
    shortId: z.string().min(1),
    reason: z.string().min(1).max(DREAM_MAX_REASON_CHARS),
  })
  .strict();

const DreamResolveScratchpadOpSchema = z
  .object({
    op: z.literal("resolve_scratchpad"),
    id: z.string().min(1),
    status: z.enum(["done", "parked"]),
    note: z.string().max(DREAM_MAX_SCRATCHPAD_NOTE_CHARS).optional(),
  })
  .strict();

export const DreamOperationSchema: z.ZodType<DreamOperation> = z.discriminatedUnion("op", [
  DreamAddOpSchema,
  DreamSupersedeOpSchema,
  DreamRetopicOpSchema,
  DreamPromoteOpSchema,
  DreamDemoteOpSchema,
  DreamArchiveOpSchema,
  DreamResolveScratchpadOpSchema,
]);

export const DreamPlanSchema: z.ZodType<DreamPlan> = z
  .object({
    operations: z.array(DreamOperationSchema),
    sharedSignals: z.array(DreamSharedSignalSchema).optional().default([]),
  })
  .strict();

export const DreamRunStatsSchema: z.ZodType<DreamRunStats> = z
  .object({
    added: z.number().int().nonnegative(),
    superseded: z.number().int().nonnegative(),
    promoted: z.number().int().nonnegative(),
    demoted: z.number().int().nonnegative(),
    archived: z.number().int().nonnegative(),
    retopicked: z.number().int().nonnegative(),
    scratchpadResolved: z.number().int().nonnegative(),
    signalsEmitted: z.number().int().nonnegative(),
    signalsConsumed: z.number().int().nonnegative(),
  })
  .strict();

export const DreamRevisionsSchema: z.ZodType<DreamRevisions> = z.record(
  z.string(),
  z.number().int().nonnegative(),
);

export const DreamSnapshotEntrySchema: z.ZodType<DreamSnapshotEntry> = z
  .object({
    id: z.string().min(1),
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    botId: z.string().nullable(),
    scope: DreamScopeSchema,
    documentPath: z.string().min(1),
    authorBotId: z.string().nullable(),
    kind: DreamEntryKindSchema,
    tier: z.enum(["hot", "cold", "archived"]),
    shortId: z.string().min(1),
    topic: z.string(),
    content: z.string(),
    savedDate: z.string().nullable(),
    expiresAt: z.string().nullable(),
    endsWhen: z.string().nullable(),
    importance: z.number().int(),
    hitCount: z.number().int().nonnegative(),
    lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
    supersededById: z.string().nullable(),
    sourceRunId: z.string().nullable(),
    sourceThreadId: z.string().nullable(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const DreamSnapshotScratchpadSchema: z.ZodType<DreamSnapshotScratchpadItem> = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    status: z.string(),
    notes: z.string(),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const DreamSnapshotSchema: z.ZodType<DreamSnapshot> = z
  .object({
    committedAt: z.iso.datetime({ offset: true }),
    operations: z.array(DreamOperationSchema),
    createdEntryIds: z.array(z.string().min(1)),
    createdEntries: z.array(DreamSnapshotEntrySchema),
    previousEntries: z.array(DreamSnapshotEntrySchema),
    previousScratchpadItems: z.array(DreamSnapshotScratchpadSchema),
    consumedSignalRunIds: z.array(z.string().min(1)),
    postUpdatedAt: z.record(z.string(), z.iso.datetime({ offset: true })).optional(),
  })
  .strict();

const FENCE_HEADER_RE = /^```(?:json)?[ \t]*$/i;

function extractSingleFencedJson(trimmed: string): string | null {
  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline < 0) return null;
  const header = trimmed.slice(0, firstNewline).replace(/\r$/, "");
  if (!FENCE_HEADER_RE.test(header)) return null;
  if (!trimmed.endsWith("```")) return null;
  const beforeClose = trimmed.slice(firstNewline + 1, trimmed.length - 3);
  if (!beforeClose.endsWith("\n")) return null;
  const body = beforeClose.slice(0, -1).replace(/\r$/, "");
  if (body.includes("\n```")) return null;
  return body.trim();
}

/** Extracts and validates a DreamPlan from raw JSON or a single fenced ```json``` block. */
export function parseDreamModelOutput(
  rawText: string,
): { ok: true; data: DreamPlan } | { ok: false; reason: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty_output" };
  }

  let jsonText = trimmed;
  if (trimmed.startsWith("```")) {
    const extracted = extractSingleFencedJson(trimmed);
    if (extracted === null) {
      return { ok: false, reason: "invalid_json_fence" };
    }
    jsonText = extracted;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  const parsedPlan = DreamPlanSchema.safeParse(parsedJson);
  if (!parsedPlan.success) {
    return { ok: false, reason: "invalid_plan_schema" };
  }

  return { ok: true, data: parsedPlan.data };
}
