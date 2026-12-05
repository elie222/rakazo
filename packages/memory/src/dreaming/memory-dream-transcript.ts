import {
  blocksToAgentHistoryText,
  sliceWellFormed,
  validTimezoneOrUtc,
  wallClock,
} from "@rakazo/core";
import { storedMessageBlocks } from "@rakazo/db";
import {
  DREAM_COLD_START_DAYS,
  DREAM_MAX_MESSAGE_CHARS,
  DREAM_MAX_MESSAGES_PER_RUN,
  DREAM_MAX_TRANSCRIPT_CHARS,
} from "./memory-dream-constants.js";
import { computeColdStartCutoff } from "./memory-dream-gate.js";

const DAY_MS = 86_400_000;
const SKIPPED_BLOCK_KINDS = new Set(["steps", "feedback_receipt", "progress", "delivery"]);
const HTML_MARKUP_TAG_RE =
  /<(?:!DOCTYPE\b[^<>]*|\/?(?:html|head|body|div|span|p|br|hr|table|thead|tbody|tr|td|th|ul|ol|li|section|article|header|footer|nav|main|aside|img|a|h[1-6]|pre|code|blockquote|form|input|button|select|option|label)(?=[\s/>])[^<>]*)>/gi;
const MIN_JSON_LINE_CHARS = 200;

export interface DreamTranscriptMessageInput {
  id: string;
  seq: number;
  role: string;
  blocks: unknown;
  createdAt: Date;
}

export interface DehydrateDreamTranscriptOptions {
  messages: readonly DreamTranscriptMessageInput[];
  timezone?: string | null;
  previousCursorToSeq?: number | null;
  now?: Date;
  isColdStart?: boolean;
  maxMessages?: number;
  maxMessageChars?: number;
  maxTotalChars?: number;
  coldStartDays?: number;
}

export interface DehydratedDreamMessage {
  id: string;
  seq: number;
  role: string;
  date: string;
  line: string;
}

export interface DehydratedDreamTranscript {
  transcript: string;
  messages: DehydratedDreamMessage[];
  scannedMessageCount: number;
  cursorFromSeq: number;
  cursorToSeq: number | null;
  truncatedByBudget: boolean;
}

/** Linear O(N) block stripper for `<script>`, `<style>`, and `<!-- ... -->` without backtracking. */
function stripDelimitedBlocks(
  text: string,
  openPrefixLower: string,
  closeTagLower: string,
  requireTagBoundary: boolean,
  replacement: string,
): string {
  const lower = text.toLowerCase();
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    const openIdx = lower.indexOf(openPrefixLower, cursor);
    if (openIdx < 0) {
      out += text.slice(cursor);
      break;
    }
    if (requireTagBoundary) {
      const nextChar = lower[openIdx + openPrefixLower.length] ?? "";
      if (nextChar !== ">" && nextChar !== " " && nextChar !== "\t" && nextChar !== "\n") {
        out += text.slice(cursor, openIdx + openPrefixLower.length);
        cursor = openIdx + openPrefixLower.length;
        continue;
      }
    }
    const openEnd = requireTagBoundary
      ? text.indexOf(">", openIdx + openPrefixLower.length)
      : openIdx + openPrefixLower.length;
    if (openEnd < 0) {
      out += text.slice(cursor);
      break;
    }
    const closeIdx = lower.indexOf(closeTagLower, openEnd + (requireTagBoundary ? 1 : 0));
    if (closeIdx < 0) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, openIdx) + replacement;
    cursor = closeIdx + closeTagLower.length;
  }
  return out;
}

function stripFencedJsonBlocks(text: string): string {
  const lower = text.toLowerCase();
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    const openIdx = lower.indexOf("```json", cursor);
    if (openIdx < 0) {
      out += text.slice(cursor);
      break;
    }
    const afterPrefix = lower[openIdx + 7] ?? "";
    if (afterPrefix !== "" && !/\s/.test(afterPrefix)) {
      out += text.slice(cursor, openIdx + 7);
      cursor = openIdx + 7;
      continue;
    }
    const closeIdx = lower.indexOf("```", openIdx + 7);
    if (closeIdx < 0) {
      out += text.slice(cursor);
      break;
    }
    out += `${text.slice(cursor, openIdx)}[omitted json payload]`;
    cursor = closeIdx + 3;
  }
  return out;
}

function stripVerbosePayloads(rawText: string): string {
  let text = rawText.replace(/\r\n/g, "\n");
  text = stripDelimitedBlocks(text, "<script", "</script>", true, " ");
  text = stripDelimitedBlocks(text, "<style", "</style>", true, " ");
  text = stripDelimitedBlocks(text, "<!--", "-->", false, " ");
  text = text.replace(HTML_MARKUP_TAG_RE, " ");
  text = stripFencedJsonBlocks(text);

  const lines = text.split("\n").map((line) => {
    const trimmed = line.trim();
    if (
      trimmed.length >= MIN_JSON_LINE_CHARS &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")))
    ) {
      try {
        JSON.parse(trimmed);
        return "[omitted json payload]";
      } catch {
        // Keep ordinary prose that merely starts and ends with brackets.
      }
    }
    return line;
  });

  return lines
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function capMessageLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  if (maxChars <= 1) return sliceWellFormed(line, maxChars);
  return `${sliceWellFormed(line, maxChars - 1)}…`;
}

function formatTranscriptMessage(
  msg: DreamTranscriptMessageInput,
  zone: string,
  maxMessageChars: number,
): DehydratedDreamMessage | null {
  const blocks = storedMessageBlocks({ id: msg.id, blocks: msg.blocks }).filter(
    (block) => !SKIPPED_BLOCK_KINDS.has(block.kind),
  );
  const rawBody = blocksToAgentHistoryText(blocks);
  const cleanedBody = stripVerbosePayloads(rawBody);
  if (!cleanedBody) return null;

  const date = wallClock(msg.createdAt, zone).slice(0, 10);
  const roleLabel = msg.role.trim() || "unknown";
  const line = capMessageLine(`[${date}] ${roleLabel}: ${cleanedBody}`, maxMessageChars);
  return {
    id: msg.id,
    seq: msg.seq,
    role: roleLabel,
    date,
    line,
  };
}

/**
 * Dehydrates incremental `bot.thread` messages into bounded, date-stamped transcript lines.
 * Strips noisy tool-step/HTML/JSON payloads and tracks monotonic `cursorFromSeq` / `cursorToSeq`.
 */
export function dehydrateDreamTranscript(
  options: DehydrateDreamTranscriptOptions,
): DehydratedDreamTranscript {
  const cursorFromSeq = options.previousCursorToSeq ?? -1;
  if (options.messages.length === 0) {
    return {
      transcript: "",
      messages: [],
      scannedMessageCount: 0,
      cursorFromSeq,
      cursorToSeq: options.previousCursorToSeq ?? null,
      truncatedByBudget: false,
    };
  }

  const now = options.now ?? new Date();
  const zone = validTimezoneOrUtc(options.timezone ?? "UTC");
  const maxMessages = options.maxMessages ?? DREAM_MAX_MESSAGES_PER_RUN;
  const maxMessageChars = options.maxMessageChars ?? DREAM_MAX_MESSAGE_CHARS;
  const maxTotalChars = options.maxTotalChars ?? DREAM_MAX_TRANSCRIPT_CHARS;
  const coldStartDays = options.coldStartDays ?? DREAM_COLD_START_DAYS;

  const sorted = [...options.messages].sort((left, right) => left.seq - right.seq);
  const latestSeq = sorted[sorted.length - 1]!.seq;

  if (options.isColdStart) {
    const cutoffMs =
      coldStartDays === DREAM_COLD_START_DAYS
        ? computeColdStartCutoff(now).getTime()
        : now.getTime() - coldStartDays * DAY_MS;
    const recent = sorted.filter((msg) => msg.createdAt.getTime() >= cutoffMs);
    const window = recent.slice(-maxMessages);
    let truncatedByBudget = recent.length > window.length || window.length < sorted.length;

    const keptNewestFirst: DehydratedDreamMessage[] = [];
    let totalChars = 0;
    for (let i = window.length - 1; i >= 0; i -= 1) {
      const formatted = formatTranscriptMessage(window[i]!, zone, maxMessageChars);
      if (!formatted) continue;
      const sep = keptNewestFirst.length === 0 ? 0 : 2;
      if (totalChars + sep + formatted.line.length > maxTotalChars) {
        truncatedByBudget = true;
        break;
      }
      keptNewestFirst.push(formatted);
      totalChars += sep + formatted.line.length;
    }

    const kept = keptNewestFirst.reverse();
    return {
      transcript: kept.map((item) => item.line).join("\n\n"),
      messages: kept,
      scannedMessageCount: window.length,
      cursorFromSeq,
      cursorToSeq: latestSeq,
      truncatedByBudget,
    };
  }

  const batch = sorted.slice(0, maxMessages);
  let truncatedByBudget = sorted.length > batch.length;
  const kept: DehydratedDreamMessage[] = [];
  let totalChars = 0;
  let lastIncludedSeq = options.previousCursorToSeq ?? null;
  let scannedCount = 0;

  for (const msg of batch) {
    const formatted = formatTranscriptMessage(msg, zone, maxMessageChars);
    if (!formatted) {
      scannedCount += 1;
      lastIncludedSeq = msg.seq;
      continue;
    }
    const sep = kept.length === 0 ? 0 : 2;
    if (totalChars + sep + formatted.line.length > maxTotalChars) {
      truncatedByBudget = true;
      break;
    }
    kept.push(formatted);
    totalChars += sep + formatted.line.length;
    scannedCount += 1;
    lastIncludedSeq = msg.seq;
  }

  return {
    transcript: kept.map((item) => item.line).join("\n\n"),
    messages: kept,
    scannedMessageCount: scannedCount,
    cursorFromSeq,
    cursorToSeq: lastIncludedSeq,
    truncatedByBudget,
  };
}
