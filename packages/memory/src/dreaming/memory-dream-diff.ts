import { readJsonColumn } from "@rakazo/db";
import {
  MAX_BOT_MEMORY_TOPIC_LENGTH,
  normalizedEntryContent,
  normalizeMemoryLine,
  normalizeMemoryTopic,
} from "../entries/memory-entry-parse.js";
import {
  DreamRevisionsSchema,
  DreamRunStatsSchema,
  DreamSharedSignalsSchema,
  DreamSnapshotSchema,
} from "./memory-dream-schema.js";
import type {
  DreamRevisions,
  DreamRunStats,
  DreamScope,
  DreamSharedSignal,
  DreamSnapshot,
  DreamSnapshotEntry,
} from "./types.js";

export interface DreamRunDiffInput {
  id: string;
  scope: string;
  botId: string | null;
  status: string;
  triggerReason: string;
  rejectReason?: string | null;
  promptVersion: string;
  createdAt: Date;
  revertedAt?: Date | null;
  stats: unknown;
  beforeRevisions?: unknown;
  afterRevisions?: unknown;
  sharedSignals?: string | null;
  snapshot?: string | null;
}

export interface DreamEntryDiffView {
  shortId: string;
  topic: string;
  tier: string;
  content: string;
  expiresAt: string | null;
  endsWhen: string | null;
}

export interface DreamEntryDiffItem {
  kind:
    | "added"
    | "superseded"
    | "retopicked"
    | "promoted"
    | "demoted"
    | "archived"
    | "overflow_demoted";
  targetShortIds?: string[];
  before?: DreamEntryDiffView[];
  after?: DreamEntryDiffView;
}

export interface DreamScratchpadDiffItem {
  id: string;
  title: string;
  beforeStatus: string;
  afterStatus: string;
}

export interface DreamRunDiff {
  runId: string;
  scope: DreamScope;
  botId: string | null;
  status: string;
  triggerReason: string;
  rejectReason: string | null;
  beforeRevisions: DreamRevisions;
  afterRevisions: DreamRevisions;
  stats: DreamRunStats;
  entries: DreamEntryDiffItem[];
  scratchpad: DreamScratchpadDiffItem[];
  sharedSignals: DreamSharedSignal[];
  text: string;
}

const EMPTY_STATS: DreamRunStats = {
  added: 0,
  superseded: 0,
  promoted: 0,
  demoted: 0,
  archived: 0,
  retopicked: 0,
  scratchpadResolved: 0,
  signalsEmitted: 0,
  signalsConsumed: 0,
};

function toDiffView(entry: DreamSnapshotEntry): DreamEntryDiffView {
  return {
    shortId: entry.shortId,
    topic: entry.topic,
    tier: entry.tier,
    content: entry.content,
    expiresAt: entry.expiresAt,
    endsWhen: entry.endsWhen,
  };
}

function parseEncryptedJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return Symbol("invalid_json");
  }
}

function formatRevisionPairs(before: DreamRevisions, after: DreamRevisions): string {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  if (keys.length === 0) return "";
  const parts = keys.map((key) => `${key} ${before[key] ?? 0}->${after[key] ?? 0}`);
  return `Revisions: ${parts.join(", ")}`;
}

/**
 * Formats a decrypted `MemoryDreamRun` into structured and concise text entry-level diffs
 * without scanning external tables.
 */
export function formatDreamRunDiff(run: DreamRunDiffInput): DreamRunDiff {
  const scope: DreamScope = run.scope === "user" ? "user" : "bot";
  const stats = readJsonColumn(
    DreamRunStatsSchema,
    run.stats,
    { table: "memory_dream_runs", column: "stats", id: run.id },
    { fallback: EMPTY_STATS },
  );
  const beforeRevisions = run.beforeRevisions
    ? readJsonColumn(
        DreamRevisionsSchema,
        run.beforeRevisions,
        { table: "memory_dream_runs", column: "beforeRevisions", id: run.id },
        { fallback: {} },
      )
    : {};
  const afterRevisions = run.afterRevisions
    ? readJsonColumn(
        DreamRevisionsSchema,
        run.afterRevisions,
        { table: "memory_dream_runs", column: "afterRevisions", id: run.id },
        { fallback: {} },
      )
    : {};

  const sharedSignals: DreamSharedSignal[] = run.sharedSignals
    ? readJsonColumn(
        DreamSharedSignalsSchema,
        parseEncryptedJson(run.sharedSignals),
        { table: "memory_dream_runs", column: "sharedSignals", id: run.id },
        { fallback: [] },
      )
    : [];

  const snapshot: DreamSnapshot | null = run.snapshot
    ? readJsonColumn(
        DreamSnapshotSchema.nullable(),
        parseEncryptedJson(run.snapshot),
        { table: "memory_dream_runs", column: "snapshot", id: run.id },
        { fallback: null },
      )
    : null;

  const entries: DreamEntryDiffItem[] = [];
  const scratchpad: DreamScratchpadDiffItem[] = [];

  if (snapshot) {
    const prevByShortId = new Map(snapshot.previousEntries.map((entry) => [entry.shortId, entry]));
    const prevScratchpadById = new Map(
      snapshot.previousScratchpadItems.map((item) => [item.id, item]),
    );
    const consumedCreatedIndices = new Set<number>();
    const explainedPrevShortIds = new Set<string>();

    const takeCreatedEntry = (rawContent: string): DreamSnapshotEntry | undefined => {
      const wanted = normalizedEntryContent(normalizeMemoryLine(rawContent));
      for (let i = 0; i < snapshot.createdEntries.length; i += 1) {
        if (consumedCreatedIndices.has(i)) continue;
        const candidate = snapshot.createdEntries[i]!;
        if (normalizedEntryContent(candidate.content) === wanted) {
          consumedCreatedIndices.add(i);
          return candidate;
        }
      }
      return undefined;
    };

    for (const op of snapshot.operations) {
      if (op.op === "add") {
        const created = takeCreatedEntry(op.content);
        if (created) {
          entries.push({ kind: "added", after: toDiffView(created) });
        }
        continue;
      }

      if (op.op === "supersede") {
        const created = takeCreatedEntry(op.content);
        const beforeViews: DreamEntryDiffView[] = [];
        for (const targetShortId of op.targetShortIds) {
          explainedPrevShortIds.add(targetShortId);
          const prev = prevByShortId.get(targetShortId);
          if (prev) beforeViews.push(toDiffView(prev));
        }
        entries.push({
          kind: "superseded",
          targetShortIds: op.targetShortIds,
          before: beforeViews,
          after: created ? toDiffView(created) : undefined,
        });
        continue;
      }

      if (op.op === "retopic") {
        const nextTopic = normalizeMemoryTopic(op.topic, MAX_BOT_MEMORY_TOPIC_LENGTH);
        for (const shortId of op.shortIds) {
          explainedPrevShortIds.add(shortId);
          const prev = prevByShortId.get(shortId);
          if (!prev) continue;
          entries.push({
            kind: "retopicked",
            targetShortIds: [shortId],
            before: [toDiffView(prev)],
            after: { ...toDiffView(prev), topic: nextTopic },
          });
        }
        continue;
      }

      if (op.op === "promote" || op.op === "demote" || op.op === "archive") {
        explainedPrevShortIds.add(op.shortId);
        const prev = prevByShortId.get(op.shortId);
        if (!prev) continue;
        const afterTier = op.op === "promote" ? "hot" : op.op === "demote" ? "cold" : "archived";
        const kind = op.op === "promote" ? "promoted" : op.op === "demote" ? "demoted" : "archived";
        entries.push({
          kind,
          targetShortIds: [op.shortId],
          before: [toDiffView(prev)],
          after: { ...toDiffView(prev), tier: afterTier },
        });
        continue;
      }

      if (op.op === "resolve_scratchpad") {
        const prev = prevScratchpadById.get(op.id);
        scratchpad.push({
          id: op.id,
          title: prev?.title ?? op.id,
          beforeStatus: prev?.status ?? "open",
          afterStatus: op.status,
        });
      }
    }

    for (const prev of snapshot.previousEntries) {
      if (explainedPrevShortIds.has(prev.shortId)) continue;
      entries.push({
        kind: "overflow_demoted",
        targetShortIds: [prev.shortId],
        before: [toDiffView(prev)],
        after: { ...toDiffView(prev), tier: "cold" },
      });
    }
  }

  const lines: string[] = [
    `DreamRun ${run.id} (${scope}${run.botId ? `:${run.botId}` : ""}) [${run.status}] reason=${run.triggerReason}${run.rejectReason ? ` reject=${run.rejectReason}` : ""}`,
  ];
  const revLine = formatRevisionPairs(beforeRevisions, afterRevisions);
  if (revLine) lines.push(revLine);

  for (const item of entries) {
    if (item.kind === "added" && item.after) {
      lines.push(`+ [${item.after.shortId}] (${item.after.topic}) ${item.after.content}`);
    } else if (item.kind === "superseded") {
      const fromIds = item.targetShortIds?.join(", ") ?? "";
      const beforeText = item.before?.map((b) => `"${b.content}"`).join(" + ") ?? "";
      const afterText = item.after
        ? `[${item.after.shortId}] (${item.after.topic}) "${item.after.content}"`
        : "";
      lines.push(`~ [${fromIds}] ${beforeText} -> ${afterText}`);
    } else if (item.kind === "retopicked" && item.before?.[0] && item.after) {
      lines.push(`@ [${item.after.shortId}] topic: ${item.before[0].topic} -> ${item.after.topic}`);
    } else if (item.kind === "promoted" && item.before?.[0] && item.after) {
      lines.push(`^ [${item.after.shortId}] tier: ${item.before[0].tier} -> ${item.after.tier}`);
    } else if (item.kind === "demoted" && item.before?.[0] && item.after) {
      lines.push(`v [${item.after.shortId}] tier: ${item.before[0].tier} -> ${item.after.tier}`);
    } else if (item.kind === "archived" && item.before?.[0]) {
      lines.push(`- [${item.before[0].shortId}] archived: ${item.before[0].content}`);
    } else if (item.kind === "overflow_demoted" && item.before?.[0] && item.after) {
      lines.push(
        `! [${item.after.shortId}] overflow_demoted: ${item.before[0].tier} -> ${item.after.tier}`,
      );
    }
  }

  for (const sp of scratchpad) {
    lines.push(`* [${sp.id}] ${sp.title}: ${sp.beforeStatus} -> ${sp.afterStatus}`);
  }

  for (const signal of sharedSignals) {
    lines.push(
      `> signal [${signal.targetShortId}] (${signal.kind}, ${signal.observedDate}): ${signal.evidence}`,
    );
  }

  if (entries.length === 0 && scratchpad.length === 0 && sharedSignals.length === 0) {
    lines.push(
      !run.snapshot && run.status === "applied" ? "Snapshot pruned." : "No entry changes.",
    );
  }

  return {
    runId: run.id,
    scope,
    botId: run.botId,
    status: run.status,
    triggerReason: run.triggerReason,
    rejectReason: run.rejectReason ?? null,
    beforeRevisions,
    afterRevisions,
    stats,
    entries,
    scratchpad,
    sharedSignals,
    text: lines.join("\n"),
  };
}
