import { MEMORY_ARCHIVE_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";

const SAVED_STAMP = /\s*\(saved (\d{4}-\d{2}-\d{2})(?:,\s*ends\s+(.+))?\)$/;
const ENDS_ONLY_STAMP = /\s*\(ends\s+(.+)\)$/;
const HEADING_H1 = /^#\s+(.+)$/;
const HEADING_H2 = /^##\s+(.+)$/;
const HEADING_SUB = /^#{3,6}\s+(.+)$/;
const ANY_HEADING = /^#{1,6}\s+/;

export const DEFAULT_MEMORY_TOPIC = "General";

/** Collapses line breaks and repeated whitespace into a single trimmed line. */
export function normalizeMemoryLine(value?: string | null): string {
  return (value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Collapses line breaks and repeated whitespace in a topic label, defaulting blank to `"General"`. */
export function normalizeMemoryTopic(topic?: string | null, maxLength = 80): string {
  const cleaned = normalizeMemoryLine(topic);
  if (!cleaned) return DEFAULT_MEMORY_TOPIC;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}

export interface ParsedEntryLine {
  content: string;
  savedDate: string | null;
  expiresAt: string | null;
  endsWhen: string | null;
}

export interface ParsedMemoryEntry extends ParsedEntryLine {
  topic: string;
  normalizedKey: string;
  contentKey: string;
}

export interface ParsedMemoryDocument {
  heading: string | null;
  entries: ParsedMemoryEntry[];
}

/** Validates a YYYY-MM-DD calendar date without rolling invalid days forward. */
export function isIsoDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

/** Splits an optional `until` specification into an explicit YYYY-MM-DD expiry date or an event condition. */
export function parseUntil(until?: string | null): {
  expiresAt: string | null;
  endsWhen: string | null;
} {
  if (!until) return { expiresAt: null, endsWhen: null };
  const cleaned = until
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^until\s+/i, "")
    .replace(/[()]/g, "")
    .trim();
  if (!cleaned) return { expiresAt: null, endsWhen: null };
  if (isIsoDate(cleaned)) return { expiresAt: cleaned, endsWhen: null };
  const event = cleaned.replace(/^when\s+/i, "").trim();
  return event ? { expiresAt: null, endsWhen: event } : { expiresAt: null, endsWhen: null };
}

/** Normalizes entry text for saved-date-independent set reconciliation. */
export function normalizedEntryContent(content: string): string {
  return content.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

/** Computes the saved-date-stripped key used to match entries across document edits and moves. */
export function normalizedEntryKey(entry: {
  content: string;
  expiresAt?: string | null;
  endsWhen?: string | null;
}): string {
  const base = normalizedEntryContent(entry.content);
  if (entry.expiresAt) return `${base} (ends ${entry.expiresAt})`;
  if (entry.endsWhen) {
    return `${base} (ends when ${entry.endsWhen.replace(/^when\s+/i, "").trim()})`;
  }
  return base;
}

/** Parses one Markdown line into clean content and optional saved/end metadata. */
export function parseEntryLine(rawLine: string): ParsedEntryLine | null {
  const trimmed = rawLine.trim();
  if (!trimmed || ANY_HEADING.test(trimmed)) return null;

  let content = trimmed;
  let savedDate: string | null = null;
  let expiresAt: string | null = null;
  let endsWhen: string | null = null;

  const savedMatch = SAVED_STAMP.exec(trimmed);
  if (savedMatch) {
    const candidateDate = savedMatch[1]!;
    if (isIsoDate(candidateDate)) savedDate = candidateDate;
    if (savedMatch[2]) {
      const parsedEnd = parseUntil(savedMatch[2]);
      expiresAt = parsedEnd.expiresAt;
      endsWhen = parsedEnd.endsWhen;
    }
    content = trimmed.slice(0, savedMatch.index).trim();
  } else {
    const endsMatch = ENDS_ONLY_STAMP.exec(trimmed);
    if (endsMatch?.[1]) {
      const parsedEnd = parseUntil(endsMatch[1]);
      expiresAt = parsedEnd.expiresAt;
      endsWhen = parsedEnd.endsWhen;
      content = trimmed.slice(0, endsMatch.index).trim();
    }
  }

  if (!content) return null;
  return { content, savedDate, expiresAt, endsWhen };
}

/** Extracts the leading `# Title` line from a Markdown document if one exists. */
export function extractLeadingHeading(markdown: string): string | null {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return HEADING_H1.test(trimmed) ? trimmed : null;
  }
  return null;
}

/** Parses a Markdown memory document into its leading heading and structured entries with topics. */
export function parseMemoryDocument(
  markdown: string,
  options: { defaultTopic?: string } = {},
): ParsedMemoryDocument {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const defaultTopic = options.defaultTopic?.trim() || DEFAULT_MEMORY_TOPIC;
  let heading: string | null = null;
  let parentTopic: string | null = null;
  let currentTopic = defaultTopic;
  const entries: ParsedMemoryEntry[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const h1 = HEADING_H1.exec(trimmed);
    if (h1) {
      if (heading === null && entries.length === 0) {
        heading = trimmed;
      } else {
        parentTopic = normalizeMemoryTopic(h1[1]);
        currentTopic = parentTopic;
      }
      continue;
    }
    const h2 = HEADING_H2.exec(trimmed);
    if (h2) {
      parentTopic = normalizeMemoryTopic(h2[1]);
      currentTopic = parentTopic;
      continue;
    }
    const hSub = HEADING_SUB.exec(trimmed);
    if (hSub) {
      const sub = normalizeMemoryLine(hSub[1]);
      if (sub) {
        currentTopic = normalizeMemoryTopic(parentTopic ? `${parentTopic} / ${sub}` : sub);
      }
      continue;
    }
    const parsed = parseEntryLine(trimmed);
    if (!parsed) continue;
    entries.push({
      ...parsed,
      topic: currentTopic,
      contentKey: normalizedEntryContent(parsed.content),
      normalizedKey: normalizedEntryKey(parsed),
    });
  }

  return { heading, entries };
}

/** Formats one entry as a clean persisted Markdown line with no short ID prefix. */
export function formatEntryLine(entry: {
  content: string;
  savedDate: string | null;
  expiresAt: string | null;
  endsWhen: string | null;
}): string {
  const text = entry.content.trim();
  const endPart = entry.expiresAt
    ? `ends ${entry.expiresAt}`
    : entry.endsWhen
      ? `ends when ${entry.endsWhen.replace(/^when\s+/i, "").trim()}`
      : "";
  if (entry.savedDate && endPart) {
    return `${text} (saved ${entry.savedDate}, ${endPart})`;
  }
  if (entry.savedDate) {
    return `${text} (saved ${entry.savedDate})`;
  }
  if (endPart) {
    return `${text} (${endPart})`;
  }
  return text;
}

/** Renders entries into clean Markdown grouped by `## Topic` when needed, omitting short IDs. */
export function renderMemoryDocument(
  entries: ReadonlyArray<{
    topic: string;
    content: string;
    savedDate: string | null;
    expiresAt: string | null;
    endsWhen: string | null;
  }>,
  options: { path?: string; heading?: string | null } = {},
): string {
  const heading = options.heading?.trim() || null;
  if (entries.length === 0) {
    if (options.path === MEMORY_ARCHIVE_PATH || options.path === MEMORY_LOG_PATH) return "";
    return heading ? `${heading}\n\n` : "";
  }

  const grouped = new Map<string, string[]>();
  for (const entry of entries) {
    const topic = normalizeMemoryTopic(entry.topic);
    const bucket = grouped.get(topic);
    const line = formatEntryLine(entry);
    if (bucket) bucket.push(line);
    else grouped.set(topic, [line]);
  }

  const singleGeneralTopic = grouped.size === 1 && grouped.has(DEFAULT_MEMORY_TOPIC);
  const body = singleGeneralTopic
    ? `${grouped.get(DEFAULT_MEMORY_TOPIC)!.join("\n")}\n`
    : `${[...grouped.entries()]
        .map(([topic, lines]) => `## ${topic}\n${lines.join("\n")}`)
        .join("\n\n")}\n`;

  return heading ? `${heading}\n\n${body}` : body;
}
