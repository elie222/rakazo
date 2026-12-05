import { unescapePromptData } from "@rakazo/core";
import {
  isIsoDate,
  MAX_BOT_MEMORY_TOPIC_LENGTH,
  normalizeMemoryLine,
  normalizeMemoryTopic,
  parseUntil,
} from "../entries/memory-entry-parse.js";
import { IMPORTANCE_VALUES } from "../entries/memory-entry-scoring.js";
import type { MemoryEntryRecord } from "../entries/types.js";
import {
  DREAM_BULK_DESTRUCTIVE_MIN_COUNT,
  DREAM_BULK_DESTRUCTIVE_RATIO,
  DREAM_MAX_OPERATIONS,
  DREAM_MAX_SHARED_SIGNAL_EVIDENCE_CHARS,
  DREAM_MAX_SHARED_SIGNALS,
} from "./memory-dream-constants.js";
import type { DreamOperation, DreamPlan, DreamScope, DreamSharedSignal } from "./types.js";

const MAX_CRITICAL_COLLAPSE_TARGETS = 2;

function stripAsciiControlChars(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += text[i]!;
    }
  }
  return out;
}

export interface ValidateDreamPlanInput {
  scope: DreamScope;
  plan: DreamPlan;
  activeEntries: readonly MemoryEntryRecord[];
  allowedEntryShortIds: ReadonlySet<string>;
  allowedScratchpadIds: ReadonlySet<string>;
  allowedReadOnlySharedShortIds: ReadonlySet<string>;
  endedBefore: string;
}

export type ValidateDreamPlanResult =
  | {
      ok: true;
      plan: DreamPlan;
      destructiveCount: number;
      activeCount: number;
    }
  | {
      ok: false;
      rejectReason: string;
    };

function isExpiredEntry(entry: MemoryEntryRecord, endedBefore: string): boolean {
  return entry.expiresAt !== null && entry.expiresAt < endedBefore;
}

function normalizeEntryContent(raw: string): string {
  return normalizeMemoryLine(unescapePromptData(raw));
}

function normalizeTopic(raw?: string): string {
  return normalizeMemoryTopic(
    raw ? unescapePromptData(raw) : undefined,
    MAX_BOT_MEMORY_TOPIC_LENGTH,
  );
}

/**
 * Resolves `expiresAt` / `endsWhen` for `supersede`: explicit `clearUntil` clears both,
 * explicit `until` parses it, 1-to-1 inherits target metadata, and N-to-1 preserves
 * shared `expiresAt` (latest when all targets expire by date) or shared `endsWhen`.
 */
export function resolveDreamSupersedeExpiry(
  targets: readonly Pick<MemoryEntryRecord, "expiresAt" | "endsWhen">[],
  until: string | undefined,
  clearUntil: boolean | undefined,
): { expiresAt: string | null; endsWhen: string | null } {
  if (clearUntil) {
    return { expiresAt: null, endsWhen: null };
  }
  if (until !== undefined) {
    return parseUntil(until);
  }
  if (targets.length === 1) {
    return { expiresAt: targets[0]!.expiresAt, endsWhen: targets[0]!.endsWhen };
  }
  if (targets.length > 1) {
    if (targets.every((target) => target.expiresAt !== null)) {
      const latest = [...targets.map((target) => target.expiresAt!)].sort().at(-1)!;
      return { expiresAt: latest, endsWhen: null };
    }
    if (targets.every((target) => target.endsWhen !== null)) {
      const uniqueEnds = [...new Set(targets.map((target) => target.endsWhen!))];
      if (uniqueEnds.length === 1) {
        return { expiresAt: null, endsWhen: uniqueEnds[0]! };
      }
    }
  }
  return { expiresAt: null, endsWhen: null };
}

/**
 * Deterministic pre-commit circuit breakers for Bot Pass and Shared Pass plans:
 * enforces scope isolation, seen-only whitelists, critical-entry protection,
 * `sharedSignals` privacy lock, duplicate-target rejection, and bulk-destruction limits.
 */
export function validateDreamPlan(input: ValidateDreamPlanInput): ValidateDreamPlanResult {
  const { scope, plan } = input;
  if (plan.operations.length > DREAM_MAX_OPERATIONS) {
    return { ok: false, rejectReason: "too_many_operations" };
  }

  const entryByShortId = new Map<string, MemoryEntryRecord>();
  for (const entry of input.activeEntries) {
    if (entry.supersededById === null) {
      entryByShortId.set(entry.shortId, entry);
    }
  }

  const seenTargetShortIds = new Set<string>();
  const seenScratchpadIds = new Set<string>();
  const destructiveShortIds = new Set<string>();
  const normalizedOps: DreamOperation[] = [];

  const claimTarget = (
    shortId: string,
  ): { ok: true; entry: MemoryEntryRecord } | { ok: false; rejectReason: string } => {
    if (!input.allowedEntryShortIds.has(shortId)) {
      return { ok: false, rejectReason: "unknown_entry_target" };
    }
    const entry = entryByShortId.get(shortId);
    if (!entry) {
      return { ok: false, rejectReason: "unknown_entry_target" };
    }
    if (seenTargetShortIds.has(shortId)) {
      return { ok: false, rejectReason: "duplicate_entry_target" };
    }
    seenTargetShortIds.add(shortId);
    return { ok: true, entry };
  };

  for (const op of plan.operations) {
    if (scope === "bot" && "scope" in op && op.scope === "user") {
      return { ok: false, rejectReason: "forbidden_user_scope_write" };
    }
    if (scope === "user") {
      if (op.op === "resolve_scratchpad") {
        return { ok: false, rejectReason: "forbidden_scratchpad_in_shared" };
      }
      if ("scope" in op && op.scope === "bot") {
        return { ok: false, rejectReason: "forbidden_bot_scope_write" };
      }
      if ((op.op === "add" || op.op === "supersede") && op.kind === "log") {
        return { ok: false, rejectReason: "forbidden_log_kind_in_shared" };
      }
    }

    if (op.op === "add") {
      const content = normalizeEntryContent(op.content);
      if (!content) {
        return { ok: false, rejectReason: "empty_content" };
      }
      const unescapedUntil = op.until !== undefined ? unescapePromptData(op.until) : undefined;
      normalizedOps.push({
        ...op,
        content,
        topic: op.topic !== undefined ? normalizeTopic(op.topic) : undefined,
        until: unescapedUntil,
      });
      continue;
    }

    if (op.op === "supersede") {
      const content = normalizeEntryContent(op.content);
      if (!content) {
        return { ok: false, rejectReason: "empty_content" };
      }
      const unescapedUntil = op.until !== undefined ? unescapePromptData(op.until) : undefined;
      const targets: MemoryEntryRecord[] = [];
      for (const targetShortId of op.targetShortIds) {
        const claimed = claimTarget(targetShortId);
        if (!claimed.ok) return claimed;
        targets.push(claimed.entry);
      }

      const { expiresAt: nextExpiresAt, endsWhen: nextEndsWhen } = resolveDreamSupersedeExpiry(
        targets,
        unescapedUntil,
        op.clearUntil,
      );

      const nonExpiredCriticalTargets = targets.filter(
        (target) =>
          target.importance >= IMPORTANCE_VALUES.critical &&
          !isExpiredEntry(target, input.endedBefore),
      );
      if (nonExpiredCriticalTargets.length > 0) {
        if (op.importance !== "critical") {
          return { ok: false, rejectReason: "critical_entry_downgrade" };
        }
        const addsNewExpiryToPermanent =
          nonExpiredCriticalTargets.some(
            (target) => target.expiresAt === null && target.endsWhen === null,
          ) &&
          (nextExpiresAt !== null || nextEndsWhen !== null);
        if (
          op.tier === "cold" ||
          (nextExpiresAt !== null && nextExpiresAt < input.endedBefore) ||
          nonExpiredCriticalTargets.length > MAX_CRITICAL_COLLAPSE_TARGETS ||
          addsNewExpiryToPermanent
        ) {
          return { ok: false, rejectReason: "critical_entry_protected" };
        }
      }

      const nonExpiredActiveTargets = targets.filter(
        (target) => target.tier !== "archived" && !isExpiredEntry(target, input.endedBefore),
      );
      const replacementIsDestructive =
        op.tier === "cold" || (nextExpiresAt !== null && nextExpiresAt < input.endedBefore);
      const destructiveTargets = replacementIsDestructive
        ? nonExpiredActiveTargets
        : nonExpiredActiveTargets.slice(1);
      for (const target of destructiveTargets) {
        destructiveShortIds.add(target.shortId);
      }

      normalizedOps.push({
        ...op,
        content,
        topic: op.topic !== undefined ? normalizeTopic(op.topic) : undefined,
        until: unescapedUntil,
      });
      continue;
    }

    if (op.op === "retopic") {
      const rawTopic = normalizeMemoryLine(unescapePromptData(op.topic));
      if (!rawTopic) {
        return { ok: false, rejectReason: "empty_topic" };
      }
      for (const shortId of op.shortIds) {
        const claimed = claimTarget(shortId);
        if (!claimed.ok) return claimed;
      }
      normalizedOps.push({
        ...op,
        topic: normalizeTopic(op.topic),
      });
      continue;
    }

    if (op.op === "promote") {
      const claimed = claimTarget(op.shortId);
      if (!claimed.ok) return claimed;
      if (claimed.entry.tier !== "cold") {
        return { ok: false, rejectReason: "invalid_promote_state" };
      }
      normalizedOps.push(op);
      continue;
    }

    if (op.op === "demote") {
      const claimed = claimTarget(op.shortId);
      if (!claimed.ok) return claimed;
      if (claimed.entry.tier !== "hot") {
        return { ok: false, rejectReason: "invalid_demote_state" };
      }
      const expired = isExpiredEntry(claimed.entry, input.endedBefore);
      if (claimed.entry.importance >= IMPORTANCE_VALUES.critical && !expired) {
        return { ok: false, rejectReason: "critical_entry_protected" };
      }
      if (!expired) {
        destructiveShortIds.add(claimed.entry.shortId);
      }
      normalizedOps.push({
        ...op,
        reason:
          op.reason !== undefined ? normalizeMemoryLine(unescapePromptData(op.reason)) : undefined,
      });
      continue;
    }

    if (op.op === "archive") {
      const claimed = claimTarget(op.shortId);
      if (!claimed.ok) return claimed;
      if (claimed.entry.tier === "archived") {
        return { ok: false, rejectReason: "invalid_archive_state" };
      }
      const expired = isExpiredEntry(claimed.entry, input.endedBefore);
      if (claimed.entry.importance >= IMPORTANCE_VALUES.critical && !expired) {
        return { ok: false, rejectReason: "critical_entry_protected" };
      }
      if (!expired) {
        destructiveShortIds.add(claimed.entry.shortId);
      }
      const reason = normalizeMemoryLine(unescapePromptData(op.reason));
      if (!reason) {
        return { ok: false, rejectReason: "empty_archive_reason" };
      }
      normalizedOps.push({
        ...op,
        reason,
      });
      continue;
    }

    if (op.op === "resolve_scratchpad") {
      if (!input.allowedScratchpadIds.has(op.id)) {
        return { ok: false, rejectReason: "unknown_scratchpad_target" };
      }
      if (seenScratchpadIds.has(op.id)) {
        return { ok: false, rejectReason: "duplicate_scratchpad_target" };
      }
      seenScratchpadIds.add(op.id);
      normalizedOps.push({
        ...op,
        note: op.note !== undefined ? unescapePromptData(op.note).trim() : undefined,
      });
    }
  }

  if (scope === "user" && plan.sharedSignals.length > 0) {
    return { ok: false, rejectReason: "forbidden_shared_signals_in_shared_pass" };
  }

  const normalizedSignals: DreamSharedSignal[] = [];
  if (scope === "bot") {
    if (plan.sharedSignals.length > DREAM_MAX_SHARED_SIGNALS) {
      return { ok: false, rejectReason: "too_many_shared_signals" };
    }
    const seenSignalTargets = new Set<string>();
    for (const signal of plan.sharedSignals) {
      if (!input.allowedReadOnlySharedShortIds.has(signal.targetShortId)) {
        return { ok: false, rejectReason: "unknown_shared_signal_target" };
      }
      if (seenSignalTargets.has(signal.targetShortId)) {
        return { ok: false, rejectReason: "duplicate_shared_signal_target" };
      }
      seenSignalTargets.add(signal.targetShortId);
      const evidence = stripAsciiControlChars(
        normalizeMemoryLine(unescapePromptData(signal.evidence)),
      ).trim();
      if (evidence.length === 0 || evidence.length > DREAM_MAX_SHARED_SIGNAL_EVIDENCE_CHARS) {
        return { ok: false, rejectReason: "invalid_shared_signal_evidence" };
      }
      if (!isIsoDate(signal.observedDate)) {
        return { ok: false, rejectReason: "invalid_shared_signal_date" };
      }
      normalizedSignals.push({
        ...signal,
        evidence,
      });
    }
  }

  const activeCount = input.activeEntries.filter(
    (entry) =>
      entry.supersededById === null &&
      entry.tier !== "archived" &&
      !isExpiredEntry(entry, input.endedBefore),
  ).length;
  const destructiveCount = destructiveShortIds.size;

  if (
    destructiveCount >= DREAM_BULK_DESTRUCTIVE_MIN_COUNT &&
    activeCount > 0 &&
    destructiveCount / activeCount > DREAM_BULK_DESTRUCTIVE_RATIO
  ) {
    return { ok: false, rejectReason: "bulk_destructive_limit" };
  }

  return {
    ok: true,
    plan: {
      operations: normalizedOps,
      sharedSignals: normalizedSignals,
    },
    destructiveCount,
    activeCount,
  };
}
