import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { splitsSurrogatePair } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { isVerbatimMcpResult } from "../../../mcp/verbatim-mcp-result.js";
import { integerArg, positiveIntegerArg } from "../../../tools/workspace-file-tools.js";
import { shortenToolResultText } from "../../context/context-selection.js";
import { VERBATIM_TOOL_RESULTS } from "../../context/runtime-context.js";
import { truncatedToolResultNote } from "../../context/runtime-context.prompt.js";
import { clipToolResultText, TOOL_RESULT_TEXT_LIMIT } from "../pi-runtime-limits.js";

const MAX_SAVED_RESULTS = 16;
const MAX_SAVED_RESULT_CHARS = 1_000_000;
const MAX_SAVED_TOTAL_CHARS = 4_000_000;
const MAX_PAUSED_RUN_STORES = 64;
// Counts UTF-16 code units across parked paused stores (~32 MB worst-case).
const MAX_PAUSED_TOTAL_CHARS = 16_000_000;
const PAUSED_STORE_TTL_MS = 30 * 60_000;

export type SavedToolResult = {
  id: string;
  toolName: string;
  text: string;
};

export function createSavedToolResultStore() {
  const runPrefix = globalThis.crypto.randomUUID().slice(0, 8);
  let seq = 0;
  let storedChars = 0;
  const entries = new Map<string, SavedToolResult>();

  return {
    save(toolName: string, text: string): SavedToolResult | undefined {
      if (text.length > MAX_SAVED_RESULT_CHARS) return undefined;
      while (
        entries.size >= MAX_SAVED_RESULTS ||
        (entries.size > 0 && storedChars + text.length > MAX_SAVED_TOTAL_CHARS)
      ) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (oldest) storedChars -= oldest.text.length;
      }
      const id = `tr-${runPrefix}-${++seq}`;
      const entry = { id, toolName, text };
      entries.set(id, entry);
      storedChars += text.length;
      return entry;
    },
    get(id: string): SavedToolResult | undefined {
      return entries.get(id);
    },
    totalChars(): number {
      return storedChars;
    },
  };
}

export type SavedToolResultStore = ReturnType<typeof createSavedToolResultStore>;

type ActiveStoreEntry = {
  store: SavedToolResultStore;
  leases: number;
  keepOnLastRelease: boolean;
};
type PausedStoreEntry = { store: SavedToolResultStore; chars: number; pausedAt: number };

const activeStoresByRun = new Map<string, ActiveStoreEntry>();
const pausedStoresByRun = new Map<string, PausedStoreEntry>();
let pausedTotalChars = 0;

function removePausedStore(runId: string): PausedStoreEntry | undefined {
  const existing = pausedStoresByRun.get(runId);
  if (!existing) return undefined;
  pausedStoresByRun.delete(runId);
  pausedTotalChars = Math.max(0, pausedTotalChars - existing.chars);
  return existing;
}

function expirePausedStores(now: number): void {
  for (const [runId, entry] of [...pausedStoresByRun.entries()]) {
    if (now - entry.pausedAt >= PAUSED_STORE_TTL_MS) removePausedStore(runId);
  }
}

function evictPausedStoresForCapacity(reserveChars: number): void {
  while (
    pausedStoresByRun.size >= MAX_PAUSED_RUN_STORES ||
    (pausedStoresByRun.size > 0 && pausedTotalChars + reserveChars > MAX_PAUSED_TOTAL_CHARS)
  ) {
    const oldest = pausedStoresByRun.keys().next().value;
    if (oldest === undefined) break;
    removePausedStore(oldest);
  }
}

/** Acquire a leased saved-output store for a run invocation without evicting active peers. */
export function acquireRunSavedToolResultStore(runId: string, now = Date.now()) {
  expirePausedStores(now);
  let active = activeStoresByRun.get(runId);
  if (!active) {
    const paused = removePausedStore(runId);
    active = {
      store: paused?.store ?? createSavedToolResultStore(),
      leases: 0,
      keepOnLastRelease: false,
    };
    activeStoresByRun.set(runId, active);
  }
  active.leases += 1;
  const ownedEntry = active;
  let released = false;

  return {
    store: ownedEntry.store,
    release(keepForResume: boolean, releaseNow = Date.now()): void {
      if (released) return;
      released = true;
      const current = activeStoresByRun.get(runId);
      if (current !== ownedEntry) return;
      ownedEntry.leases -= 1;
      if (keepForResume) ownedEntry.keepOnLastRelease = true;
      if (ownedEntry.leases > 0) return;
      activeStoresByRun.delete(runId);
      if (!ownedEntry.keepOnLastRelease) {
        removePausedStore(runId);
        return;
      }
      const chars = ownedEntry.store.totalChars();
      if (chars === 0 || chars > MAX_PAUSED_TOTAL_CHARS) return;
      expirePausedStores(releaseNow);
      removePausedStore(runId);
      evictPausedStoresForCapacity(chars);
      if (pausedStoresByRun.size >= MAX_PAUSED_RUN_STORES) return;
      pausedStoresByRun.set(runId, { store: ownedEntry.store, chars, pausedAt: releaseNow });
      pausedTotalChars += chars;
    },
  };
}

/** Parse arguments passed directly or through `use_tool` for `read_tool_result`. */
export function prepareReadToolResultArgs(raw: Record<string, unknown>) {
  const offset = integerArg(raw.offset, 0);
  const limit = positiveIntegerArg(raw.limit);
  return {
    id: String(raw.id ?? "").trim(),
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function readSavedToolResult(
  store: SavedToolResultStore | undefined,
  args: Record<string, unknown>,
) {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!id) {
    return { error: "id is required. Pass the saved result id from the shortened tool result." };
  }
  const saved = store?.get(id);
  if (!saved) {
    return {
      error: `Tool result "${id}" is not saved in this process's run memory (saved outputs are kept in process memory for active and same-process paused runs, so a process restart or eviction drops them). Call the external tool with narrower filters, or stop if full evidence is required.`,
    };
  }
  const totalChars = saved.text.length;
  const requestedOffset = integerArg(args.offset, 0) ?? 0;
  if (requestedOffset > totalChars || (totalChars > 0 && requestedOffset === totalChars)) {
    return {
      error: `offset ${requestedOffset} is past the end of tool result "${id}", which has ${totalChars} characters.`,
      id,
      toolName: saved.toolName,
      totalChars,
    };
  }
  // Snap a manual offset back before a low surrogate so each returned chunk is well-formed UTF-16.
  const startOffset =
    requestedOffset > 0 && splitsSurrogatePair(saved.text, requestedOffset)
      ? requestedOffset - 1
      : requestedOffset;
  const requestedLimit = positiveIntegerArg(args.limit);
  const maxContentChars = Math.min(
    requestedLimit ?? TOOL_RESULT_TEXT_LIMIT,
    totalChars - startOffset,
    TOOL_RESULT_TEXT_LIMIT,
  );
  const buildChunk = (endOffset: number) => {
    const rawEnd = Math.max(startOffset, Math.min(totalChars, endOffset));
    let actualEnd = rawEnd;
    if (actualEnd > startOffset && splitsSurrogatePair(saved.text, actualEnd)) {
      actualEnd = actualEnd - 1 > startOffset ? actualEnd - 1 : Math.min(totalChars, actualEnd + 1);
    }
    const content = saved.text.slice(startOffset, actualEnd);
    const truncated = actualEnd < totalChars;
    return {
      id,
      toolName: saved.toolName,
      totalChars,
      startOffset,
      endOffset: actualEnd,
      content,
      truncated,
      ...(truncated
        ? {
            nextOffset: actualEnd,
            note: `More output remains; call read_tool_result with id "${id}" and offset ${actualEnd}.`,
          }
        : {}),
    };
  };

  if (totalChars === 0) return buildChunk(0);

  let lo = 1;
  let hi = maxContentChars;
  let best = buildChunk(startOffset + 1);
  while (lo <= hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = buildChunk(startOffset + mid);
    if (JSON.stringify(candidate).length <= TOOL_RESULT_TEXT_LIMIT) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function withTruncationTrailer(text: string, noteText: string): string {
  const trailer = `\n\n[${noteText}]`;
  const budget = Math.max(128, TOOL_RESULT_TEXT_LIMIT - trailer.length - 1);
  return `${clipToolResultText(text, budget)}${trailer}`;
}

function mergeAnnotationIfFits(
  shortened: string,
  annotation: Record<string, unknown>,
): { combined: string; fits: boolean; collides?: boolean } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(shortened);
  } catch {
    // Plain text / non-JSON output falls through to bounded trailer format.
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (Object.hasOwn(record, "rakazoSavedResult")) {
    return { combined: "", fits: false, collides: true };
  }
  const combined = JSON.stringify({ ...record, ...annotation });
  return { combined, fits: combined.length <= TOOL_RESULT_TEXT_LIMIT };
}

function boundedAnnotatedPreview(annotation: Record<string, unknown>, shortened: string): string {
  const encode = (previewLen: number) =>
    JSON.stringify({
      ...annotation,
      preview: clipToolResultText(shortened, previewLen),
    });
  let lo = 0;
  let hi = Math.min(shortened.length, TOOL_RESULT_TEXT_LIMIT);
  let best = JSON.stringify(annotation);
  while (lo <= hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = encode(mid);
    if (candidate.length <= TOOL_RESULT_TEXT_LIMIT) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function hasTruthyError(value: unknown): boolean {
  return (
    value === true ||
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "object" && value !== null)
  );
}

function isToolResultError(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const record = result as {
    kind?: unknown;
    error?: unknown;
    isError?: unknown;
    details?: unknown;
  };
  if (record.isError === true || hasTruthyError(record.error)) return true;
  if (
    record.kind === "agent_tool_result" &&
    record.details &&
    typeof record.details === "object" &&
    !Array.isArray(record.details)
  ) {
    const details = record.details as { error?: unknown; isError?: unknown };
    return details.isError === true || hasTruthyError(details.error);
  }
  return false;
}

function savedTextForResult(result: unknown, serializedText: string): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return serializedText;
  const record = result as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "content" && key !== "isError") return serializedText;
  }
  if (record.isError !== undefined && typeof record.isError !== "boolean") return serializedText;
  if (!Array.isArray(record.content) || record.content.length === 0) return serializedText;
  const parts: string[] = [];
  for (const part of record.content) {
    if (!part || typeof part !== "object" || Array.isArray(part)) return serializedText;
    const item = part as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (key !== "type" && key !== "text") return serializedText;
    }
    if (item.type !== "text" || typeof item.text !== "string") return serializedText;
    parts.push(item.text);
  }
  return parts.join("\n");
}

function serializeRawResult(result: unknown, toolName: string): string | undefined {
  try {
    return JSON.stringify(result);
  } catch (error) {
    getLogger().warn("Failed to serialize tool result as JSON", { toolName, error });
    return undefined;
  }
}

export function serializeToolResult(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
  store?: SavedToolResultStore,
): string {
  const text = serializeRawResult(result, name);
  if (!text) return "ok";
  // skill-tools.ts already bounds skill content; the context budget selector may still shorten it.
  if (
    text.length <= TOOL_RESULT_TEXT_LIMIT ||
    VERBATIM_TOOL_RESULTS.has(name) ||
    isVerbatimMcpResult(name, args, verbatimMcpServers)
  ) {
    return text;
  }
  const textToSave = savedTextForResult(result, text);
  const saved = store?.save(name, textToSave);
  const noteText = saved
    ? truncatedToolResultNote(saved.id, textToSave.length, isToolResultError(result))
    : undefined;
  if ((strategy ?? DEFAULT_CONTEXT_STRATEGY) === "current") {
    if (!saved || !noteText) return clipToolResultText(text);
    return withTruncationTrailer(text, noteText);
  }
  if (!saved || !noteText) {
    return shortenToolResultText(text, TOOL_RESULT_TEXT_LIMIT, { name, arguments: args });
  }
  const annotation: Record<string, unknown> = {
    contextTruncated: true,
    rakazoSavedResult: {
      id: saved.id,
      shortenedBy: "rakazo",
      totalChars: textToSave.length,
      note: noteText,
    },
  };
  const annotationOverhead = JSON.stringify(annotation).length + 32;
  const innerBudget = Math.max(256, TOOL_RESULT_TEXT_LIMIT - annotationOverhead);
  let shortened = shortenToolResultText(text, innerBudget, { name, arguments: args });
  let merged = mergeAnnotationIfFits(shortened, annotation);
  if (merged && !merged.fits && !merged.collides) {
    const overshoot = merged.combined.length - TOOL_RESULT_TEXT_LIMIT;
    const retryBudget = Math.max(256, innerBudget - overshoot - 64);
    shortened = shortenToolResultText(text, retryBudget, { name, arguments: args });
    merged = mergeAnnotationIfFits(shortened, annotation);
  }
  if (merged?.fits) return merged.combined;
  if (merged) return boundedAnnotatedPreview(annotation, shortened);
  return withTruncationTrailer(shortened, noteText);
}
