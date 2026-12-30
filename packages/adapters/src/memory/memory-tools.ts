import type { ConnectorTool } from "@rakazo/adapter-kit";
import { REDACTED_MARKER, truncateUtf8, unescapePromptData } from "@rakazo/core";
import { botMemoryBudget } from "@rakazo/core/node/bot-memory-limit";
import type { z } from "zod";
import type { RememberInputSchema } from "../tools/builtin-conversation.tool-definition.js";
import {
  ARCHIVE_EMPTY_NOTE,
  ARCHIVE_INACTIVE_NOTE,
  ARCHIVE_NARROW_TRUNCATED_NOTE,
  ARCHIVE_NO_MATCH_NOTE,
  ARCHIVE_SCOPE_LABELS,
  ARCHIVE_TRUNCATED_NOTE,
} from "./memory-context.prompt.js";
import { withoutSavedDate } from "./memory-expiry.js";
import { memoryQueryTokens } from "./memory-query.js";

const SEMANTIC_MEMORY_TOOL_NAMES = new Set([
  "recall_memory",
  "save_memory",
  "forget_memory",
  "reflect_memory",
]);

/** `forget_memory` and `reflect_memory` are offered only when the provider implements that optional verb. */
export function selectMemoryTools(
  tools: ConnectorTool[],
  semanticMemoryConfigured: boolean,
  semanticMemoryForgets: boolean,
  semanticMemoryReflects: boolean,
  nativeMemoryEnabled = false,
): ConnectorTool[] {
  return semanticMemoryConfigured
    ? tools.filter(
        (tool) =>
          (semanticMemoryForgets || tool.name !== "forget_memory") &&
          (semanticMemoryReflects || tool.name !== "reflect_memory"),
      )
    : tools.filter(
        (tool) =>
          (nativeMemoryEnabled && tool.name === "recall_memory") ||
          !SEMANTIC_MEMORY_TOOL_NAMES.has(tool.name),
      );
}

export function appendMemoryFact(existing: string, fact: string): string {
  const next = fact.trim();
  if (!next) return existing;
  const multiline = next.includes("\n");
  const comparable = (text: string) =>
    text
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => withoutSavedDate(multiline ? line : line.trim()))
      .join("\n");
  if (`\n${comparable(existing.trimEnd())}\n`.includes(`\n${comparable(next)}\n`)) return existing;
  return existing ? `${existing}${existing.endsWith("\n") ? "" : "\n"}${next}\n` : `${next}\n`;
}

type MemoryOperation = z.infer<typeof RememberInputSchema>["operations"][number];
/** `alreadySaved` lists added facts memory already held, which were left as they were. */
export type MemoryEdit =
  | { content: string; alreadySaved?: string[] }
  | { error: string; entries: string[] };
type EntryRange = { start: number; end: number };
/** How a document's lines read where an error lists them, one shown line for each line. */
type ShowLines = (lines: string[]) => string[];

/**
 * Applies every operation in order, or none: one that fails leaves memory as it was.
 * The size cap is checked on the result only, so one call can make room and add a fact.
 */
export function editMemory(
  existing: string,
  operations: readonly MemoryOperation[],
  maxBytes?: number,
  show: ShowLines = (lines) => lines,
): MemoryEdit {
  let content = existing;
  const alreadySaved: string[] = [];
  for (const [index, operation] of operations.entries()) {
    const result = applyOperation(content, operation, show);
    if ("error" in result) {
      const which = operations.length > 1 ? `Operation ${index + 1}: ` : "";
      return { ...result, error: `${which}${result.error} Nothing was saved.` };
    }
    alreadySaved.push(...(result.alreadySaved ?? []));
    content = result.content;
  }
  const { limit, measure, unit } = botMemoryBudget(maxBytes);
  const size = measure(content);
  if (size > limit && size > measure(existing)) {
    const over = size - limit;
    return {
      error: `Memory is full: this would be ${over} ${unit}s over the ${limit}-${unit} limit, so nothing was saved. Send one remember call that makes this change and frees at least ${over} ${unit}s by removing what ended or is outdated, merging duplicates, rewriting dated histories as how things now stand, or moving detail to a file, never by abbreviating.`,
      entries: entriesOf(existing, show),
    };
  }
  // A later operation may have removed or replaced the entry an add found.
  const stillSaved = [
    ...new Set(
      alreadySaved
        .filter((fact) => appendMemoryFact(content, fact) === content)
        .map(withoutSavedDate),
    ),
  ];
  return stillSaved.length ? { content, alreadySaved: stillSaved } : { content };
}

/** Quoted wording, such as an approved title or subject line, that `before` held and `after` does not. */
export function droppedQuotes(before: string, after: string): string[] {
  const kept = after.split("\n");
  // A "(saved …)" stamp is not wording the entry holds.
  const entries = kept.map((line) => normalized(withoutSavedDate(line.trim())).toLowerCase());
  const unchanged = new Set(kept);
  // Only lines the edit removed or changed can have lost wording. Single quotes are left out:
  // they double as apostrophes.
  const quotes = before
    .split("\n")
    .filter((line) => !unchanged.has(line))
    // A straight quote after a letter or digit is an inch mark or the like, not an opening.
    .flatMap((line) => line.match(/(?<![\p{L}\p{N}])"[^"]*"|„[^“]*“|“[^”]*”/gu) ?? []);
  return [...new Set(quotes)].filter((quote) => {
    const words = normalized(quote.slice(1, -1)).toLowerCase();
    return words !== "" && !entries.some((entry) => holdsWords(entry, words));
  });
}

/** Whether `words` appears in `text` as whole words, so "art" is not found in "partial". */
function holdsWords(text: string, words: string): boolean {
  const wordChar = (char = "") => /[\p{L}\p{M}\p{N}]/u.test(char);
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1))
    if (!wordChar(text[at - 1]) && !wordChar(text[at + words.length])) return true;
  return false;
}

function applyOperation(current: string, operation: MemoryOperation, show: ShowLines): MemoryEdit {
  // The prompt shows memory escaped, so a model copying from it sends the escaped text.
  const fact = unescapePromptData(operation.action === "remove" ? "" : operation.content)
    .trim()
    .replace(/\r\n/g, "\n");
  if (operation.action === "add") {
    if (!fact) return { error: "add needs content.", entries: [] };
    const content = appendMemoryFact(current, fact);
    return content === current ? { content, alreadySaved: [fact] } : { content };
  }
  if (operation.action === "replace" && !fact)
    return { error: "replace needs content. Use remove to drop an entry.", entries: [] };
  const target = unescapePromptData(operation.old_text).trim().replace(/\r\n/g, "\n");
  if (!target) return { error: `${operation.action} needs old_text.`, entries: [] };
  const lines = current.replace(/\r\n/g, "\n").split("\n");
  const found = findEntries(lines, target, show);
  if ("error" in found) return found;
  // Copies of one entry state one fact, so all of them change: the first is replaced, the rest go.
  for (const [index, range] of [...found.entries()].reverse()) {
    const next = index === 0 && operation.action === "replace" ? fact.split("\n") : [];
    lines.splice(range.start, range.end - range.start + 1, ...next);
  }
  return { content: lines.join("\n") };
}

/**
 * The entry (line, or lines for a multi-line quote) old_text names, with any identical
 * copies: a whole entry first, then an exact quote, then one that differs only in quotes,
 * dashes or spacing.
 */
function findEntries(
  lines: string[],
  target: string,
  show: ShowLines,
): EntryRange[] | { error: string; entries: string[] } {
  const tiers = [
    () => lines.flatMap((line, i) => (line.trim() === target ? [{ start: i, end: i }] : [])),
    () => quoted(lines, target),
    () => {
      const span = target.split("\n").length;
      const loose = normalized(target);
      if (span === 1) return quoted(lines.map(normalized), loose);
      const nonEmptyLines: string[] = [];
      const originalLineNumbers: number[] = [];
      for (const [index, line] of lines.entries()) {
        const value = normalized(line);
        if (!value) continue;
        nonEmptyLines.push(value);
        originalLineNumbers.push(index);
      }
      return quoted(nonEmptyLines, loose, true).flatMap((match) => {
        const start = originalLineNumbers[match.start];
        const end = originalLineNumbers[match.end];
        return start !== undefined && end !== undefined && end - start < span
          ? [{ start, end }]
          : [];
      });
    },
  ];
  for (const tier of tiers) {
    const matches = tier();
    if (!matches.length) continue;
    const texts = new Set(matches.map((m) => lines.slice(m.start, m.end + 1).join("\n")));
    if (texts.size === 1) {
      const copies: EntryRange[] = [];
      for (const m of matches) if (m.start > (copies.at(-1)?.end ?? -1)) copies.push(m);
      return copies;
    }
    const shown = show(lines);
    return {
      error: "old_text matches more than one entry. Quote more of the one to change.",
      // Copies of one entry can be hidden differently, so each way it is shown is listed.
      entries: [...new Set(matches.map((m) => shown.slice(m.start, m.end + 1).join("\n")))],
    };
  }
  return {
    error: "No entry matches old_text. Quote the entry as it is written; the closest are listed.",
    entries: closestEntries(lines, target, show),
  };
}

function quoted(lines: string[], target: string, allowWrapping = false): EntryRange[] {
  const searchable = lines.join(allowWrapping ? " " : "\n");
  // Matches can overlap, but their starts and ends each move only forward.
  function lineCursor() {
    let index = 0;
    let end = lines[0]?.length ?? 0;
    return (offset: number) => {
      while (end < offset) {
        index++;
        end += 1 + lines[index]!.length;
      }
      return index;
    };
  }
  const startLine = lineCursor();
  const endLine = lineCursor();
  const ranges = new Map<number, EntryRange>();
  for (let at = searchable.indexOf(target); at !== -1; at = searchable.indexOf(target, at + 1)) {
    const start = startLine(at);
    if (!ranges.has(start)) ranges.set(start, { start, end: endLine(at + target.length - 1) });
  }
  return [...ranges.values()];
}

function normalized(text: string): string {
  return text
    .replace(/[‘’‚‛′`]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function closestEntries(lines: string[], target: string, show: ShowLines): string[] {
  // The marker is not wording an entry holds, so it never ranks one.
  const words = (text: string) =>
    new Set(
      text
        .replaceAll(REDACTED_MARKER, " ")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [],
    );
  const wanted = words(target);
  // Scored as shown, so hidden words neither rank an entry nor reveal themselves by its rank.
  const shown = show(lines);
  return shown
    .map((line, i) => ({ i, score: [...words(line)].filter((w) => wanted.has(w)).length }))
    .filter(({ i, score }) => score > 0 && lines[i]!.trim())
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ i }) => shown[i]!);
}

function entriesOf(content: string, show: ShowLines): string[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const shown = show(lines);
  return shown.filter((_, i) => lines[i]!.trim());
}

const MEMORY_ARCHIVE_MAX_BYTES = 8_000;
const MARKDOWN_HEADING = /^#{1,6}\s/;
type MemoryArchiveDocument = {
  scope: "member" | "bot" | "user";
  content: string;
};

/**
 * Formats archived memory entries for recall_memory, optionally filtered by keywords.
 * Archived entries are kept out of the prompt so they are never mistaken for active rules.
 */
export function readMemoryArchiveEntries(
  archives: readonly MemoryArchiveDocument[],
  query?: string,
  maxBytes = MEMORY_ARCHIVE_MAX_BYTES,
): { content: string; truncated?: boolean; note: string } {
  const nonEmpty = archives
    .map((doc) => ({ scope: doc.scope, content: doc.content.trim() }))
    .filter((doc) => doc.content.length > 0);
  if (!nonEmpty.length) {
    return { content: "", note: ARCHIVE_EMPTY_NOTE };
  }
  const tokens = memoryQueryTokens(query ?? "");
  if (!tokens.length) {
    const full = nonEmpty
      .map((doc) => `## ${ARCHIVE_SCOPE_LABELS[doc.scope]}\n${doc.content}`)
      .join("\n\n");
    const clipped = truncateUtf8(full, maxBytes, "start");
    return clipped === full
      ? { content: full, note: ARCHIVE_INACTIVE_NOTE }
      : { content: clipped, truncated: true, note: ARCHIVE_TRUNCATED_NOTE };
  }
  const scored: Array<{
    scope: MemoryArchiveDocument["scope"];
    heading: string;
    entry: string;
    score: number;
  }> = [];
  for (const doc of nonEmpty) {
    let heading = "";
    for (const rawLine of doc.content.replace(/\r\n/g, "\n").split("\n")) {
      const line = rawLine.trim();
      if (!line) {
        heading = "";
        continue;
      }
      if (MARKDOWN_HEADING.test(line)) {
        heading = line;
        continue;
      }
      const haystack = `${heading}\n${line}`.toLowerCase();
      const score = tokens.filter((token) => haystack.includes(token)).length;
      if (score > 0) scored.push({ scope: doc.scope, heading, entry: line, score });
    }
  }
  if (!scored.length) {
    return { content: "", note: ARCHIVE_NO_MATCH_NOTE };
  }
  const exact = scored.filter((item) => item.score === tokens.length);
  const chosen = exact.length ? exact : scored.sort((a, b) => b.score - a.score);
  const grouped = new Map<MemoryArchiveDocument["scope"], Map<string, string[]>>();
  for (const item of chosen) {
    const sections = grouped.get(item.scope) ?? new Map<string, string[]>();
    const list = sections.get(item.heading) ?? [];
    list.push(item.entry);
    sections.set(item.heading, list);
    grouped.set(item.scope, sections);
  }
  const full = [...grouped.entries()]
    .map(([scope, sections]) => {
      const body = [...sections.entries()]
        .map(([heading, entries]) =>
          heading ? `${heading}\n${entries.join("\n")}` : entries.join("\n"),
        )
        .join("\n\n");
      return `## ${ARCHIVE_SCOPE_LABELS[scope]}\n${body}`;
    })
    .join("\n\n");
  const clipped = truncateUtf8(full, maxBytes, "start");
  return clipped === full
    ? { content: full, note: ARCHIVE_INACTIVE_NOTE }
    : { content: clipped, truncated: true, note: ARCHIVE_NARROW_TRUNCATED_NOTE };
}
