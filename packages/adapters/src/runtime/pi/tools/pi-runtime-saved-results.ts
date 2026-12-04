import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { splitsSurrogatePair } from "@rakazo/core";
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

const activeStoresByRun = new Map<string, SavedToolResultStore>();
const pausedStoresByRun = new Map<string, SavedToolResultStore>();

export type SavedToolResult = {
  id: string;
  toolName: string;
  text: string;
};

export function createSavedToolResultStore() {
  const runPrefix = globalThis.crypto.randomUUID().slice(0, 8);
  let seq = 0;
  let totalChars = 0;
  const entries = new Map<string, SavedToolResult>();

  return {
    save(toolName: string, text: string): SavedToolResult | undefined {
      if (text.length > MAX_SAVED_RESULT_CHARS) return undefined;
      while (
        entries.size >= MAX_SAVED_RESULTS ||
        (entries.size > 0 && totalChars + text.length > MAX_SAVED_TOTAL_CHARS)
      ) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (oldest) totalChars -= oldest.text.length;
      }
      const id = `tr-${runPrefix}-${++seq}`;
      const entry = { id, toolName, text };
      entries.set(id, entry);
      totalChars += text.length;
      return entry;
    },
    get(id: string): SavedToolResult | undefined {
      return entries.get(id);
    },
  };
}

export type SavedToolResultStore = ReturnType<typeof createSavedToolResultStore>;

/** Acquire the active run's saved-output store, resuming from the paused LRU when present. */
export function savedToolResultStoreForRun(runId: string): SavedToolResultStore {
  const active = activeStoresByRun.get(runId);
  if (active) return active;

  const paused = pausedStoresByRun.get(runId);
  if (paused) {
    pausedStoresByRun.delete(runId);
    activeStoresByRun.set(runId, paused);
    return paused;
  }

  const store = createSavedToolResultStore();
  activeStoresByRun.set(runId, store);
  return store;
}

/** Move a paused run's store into the bounded paused LRU, or release it when finished/cancelled. */
export function releaseSavedToolResultStore(runId: string, keepForResume: boolean): void {
  const active = activeStoresByRun.get(runId);
  activeStoresByRun.delete(runId);
  const paused = pausedStoresByRun.get(runId);
  pausedStoresByRun.delete(runId);

  if (!keepForResume) return;
  const store = active ?? paused;
  if (!store) return;
  while (pausedStoresByRun.size >= MAX_PAUSED_RUN_STORES) {
    const oldest = pausedStoresByRun.keys().next().value;
    if (oldest === undefined) break;
    pausedStoresByRun.delete(oldest);
  }
  pausedStoresByRun.set(runId, store);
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
      error: `Tool result "${id}" is not saved in this run's memory. Call the external tool with narrower filters, or stop if full evidence is required.`,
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
  try {
    const parsed: unknown = JSON.parse(shortened);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (Object.hasOwn(record, "rakazoSavedResult")) {
        return { combined: "", fits: false, collides: true };
      }
      const combined = JSON.stringify({ ...record, ...annotation });
      return { combined, fits: combined.length <= TOOL_RESULT_TEXT_LIMIT };
    }
  } catch {
    // Plain text / non-JSON output falls through to bounded trailer format.
  }
  return undefined;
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

export function serializeToolResult(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
  store?: SavedToolResultStore,
): string {
  try {
    const text = JSON.stringify(result);
    if (!text) return "ok";
    // skill-tools.ts already bounds skill content; the context budget selector may still shorten it.
    if (
      text.length <= TOOL_RESULT_TEXT_LIMIT ||
      VERBATIM_TOOL_RESULTS.has(name) ||
      isVerbatimMcpResult(name, args, verbatimMcpServers)
    ) {
      return text;
    }
    const saved = store?.save(name, text);
    const noteText = saved
      ? truncatedToolResultNote(saved.id, text.length, isToolResultError(result))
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
        totalChars: text.length,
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
  } catch {
    return "ok";
  }
}
