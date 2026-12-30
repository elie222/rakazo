// Matches ANSI CSI/OSC escape sequences to strip terminal styling noise.
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}]*(?:${BEL}|${ESC}\\\\))`,
  "g",
);

const ERROR_LINE_PATTERN =
  /(?:^\s*(?:FAIL|FAILED|ERROR|AssertionError|TypeError|ReferenceError|SyntaxError|×|✗)\b|\b(?:error\s+TS\d+|ERR_[A-Z_]+|failures?:|failed:)\b)/i;

const SUMMARY_LINE_PATTERN =
  /(?:^\s*(?:Test Files|Tests|Suites|Passed|Failed|Duration|Start at)\b|\b\d+\s+(?:passed|failed|skipped|errors?|warnings?)\b)/i;

export type ToolOutputDigestKind = "none" | "json" | "log" | "repeated";

export interface ToolOutputDigestResult {
  applied: boolean;
  kind: ToolOutputDigestKind;
  text: string;
  originalChars: number;
  digestChars: number;
}

export interface ToolOutputDigestOptions {
  /** Only digest outputs longer than this threshold (default 4,000 chars). */
  minCharsToDigest?: number;
  /** Maximum characters to emit in the digested output (default 6,000 chars). */
  maxDigestChars?: number;
  /** Set false to disable digests completely and return original text. */
  enabled?: boolean;
  /** Maximum items to keep when summarizing JSON arrays (default 3). */
  jsonSampleItems?: number;
  /** Maximum keys to keep per JSON object (default 20). */
  jsonMaxKeys?: number;
}

/**
 * Strip ANSI escape sequences and collapse carriage-return progress bar updates
 * so only the final frame of each line remains.
 */
export function stripAnsiAndProgress(text: string): string {
  const withoutAnsi = text.replace(ANSI_ESCAPE_PATTERN, "");
  return withoutAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((part) => part.length > 0);
      return parts.length > 0 ? parts[parts.length - 1]! : "";
    })
    .join("\n");
}

/**
 * Collapse consecutive identical lines into `<line> (repeated N times)`.
 */
export function collapseRepeatedLines(lines: readonly string[]): {
  lines: string[];
  collapsedCount: number;
} {
  const out: string[] = [];
  let collapsedCount = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    let run = 1;
    while (i + run < lines.length && lines[i + run] === line) {
      run += 1;
    }
    if (run >= 3) {
      out.push(`${line} (repeated ${run} times)`);
      collapsedCount += run - 1;
    } else {
      for (let j = 0; j < run; j += 1) out.push(line);
    }
    i += run;
  }
  return { lines: out, collapsedCount };
}

function summarizeJsonValue(
  value: unknown,
  depth: number,
  sampleItems: number,
  maxKeys: number,
): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && value.length > 200) {
      return `${value.slice(0, 200)}... (${value.length} chars)`;
    }
    return value;
  }
  if (depth >= 4) {
    return Array.isArray(value)
      ? `[Array(${value.length})]`
      : `{Object(${Object.keys(value as Record<string, unknown>).length} keys)}`;
  }
  if (Array.isArray(value)) {
    const sample = value
      .slice(0, sampleItems)
      .map((item) => summarizeJsonValue(item, depth + 1, sampleItems, maxKeys));
    if (value.length > sampleItems) {
      sample.push(`... (${value.length - sampleItems} more items)`);
    }
    return sample;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries.slice(0, maxKeys)) {
    out[key] = summarizeJsonValue(item, depth + 1, sampleItems, maxKeys);
  }
  if (entries.length > maxKeys) {
    out._omittedKeys = entries.length - maxKeys;
  }
  return out;
}

/**
 * Summarize large valid JSON output while preserving structure, keys, and sample items.
 * Returns null if the text is not valid JSON or is not an object/array.
 */
export function digestJsonOutput(
  text: string,
  options?: { sampleItems?: number; maxKeys?: number },
): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const summary = summarizeJsonValue(parsed, 0, options?.sampleItems ?? 3, options?.maxKeys ?? 20);
  return `[Digest: JSON summary — call read_tool_result for full output]\n${JSON.stringify(summary, null, 2)}`;
}

/**
 * Reduce long build/test logs by preserving head/tail context, error lines,
 * and summary lines. Returns null if no build/test signals are present.
 */
export function digestBuildOrTestLog(
  lines: readonly string[],
  maxDigestChars: number,
): string | null {
  const errorIndices: number[] = [];
  const summaryIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (ERROR_LINE_PATTERN.test(line)) errorIndices.push(i);
    else if (SUMMARY_LINE_PATTERN.test(line)) summaryIndices.push(i);
  }
  if (errorIndices.length === 0 && summaryIndices.length === 0) return null;

  const keep = new Set<number>();
  for (let i = 0; i < Math.min(8, lines.length); i += 1) keep.add(i);
  for (const idx of errorIndices) {
    keep.add(idx);
    if (idx + 1 < lines.length) keep.add(idx + 1);
  }
  for (const idx of summaryIndices) keep.add(idx);
  for (let i = Math.max(0, lines.length - 8); i < lines.length; i += 1) keep.add(i);

  const ordered = [...keep].sort((a, b) => a - b);
  const keptLines: string[] = [];
  let prev = -1;
  for (const idx of ordered) {
    if (prev !== -1 && idx > prev + 1) {
      keptLines.push(`... (${idx - prev - 1} lines omitted)`);
    }
    keptLines.push(lines[idx]!);
    prev = idx;
  }

  const header = `[Digest: build/test log (${lines.length} lines -> ${ordered.length} kept) — call read_tool_result for full output]\n`;
  const body = keptLines.join("\n");
  const combined = header + body;
  if (combined.length <= maxDigestChars) return combined;
  return `${combined.slice(0, Math.max(0, maxDigestChars - 16))}\n... [truncated]`;
}

/**
 * Digest long build, test, or JSON tool output using deterministic plain-code reducers.
 * Returns `{ applied: false }` when digests are disabled, output is short, or no reducer saves space.
 */
export function digestToolOutput(
  rawText: string,
  options?: ToolOutputDigestOptions,
): ToolOutputDigestResult {
  const originalChars = rawText.length;
  if (options?.enabled === false) {
    return {
      applied: false,
      kind: "none",
      text: rawText,
      originalChars,
      digestChars: originalChars,
    };
  }
  const minChars = options?.minCharsToDigest ?? 4_000;
  const maxDigestChars = options?.maxDigestChars ?? 6_000;
  if (originalChars <= minChars) {
    return {
      applied: false,
      kind: "none",
      text: rawText,
      originalChars,
      digestChars: originalChars,
    };
  }

  const cleaned = stripAnsiAndProgress(rawText);
  const jsonDigest = digestJsonOutput(cleaned, {
    sampleItems: options?.jsonSampleItems,
    maxKeys: options?.jsonMaxKeys,
  });
  if (jsonDigest && jsonDigest.length < originalChars) {
    const text =
      jsonDigest.length <= maxDigestChars
        ? jsonDigest
        : `${jsonDigest.slice(0, Math.max(0, maxDigestChars - 16))}\n... [truncated]`;
    return { applied: true, kind: "json", text, originalChars, digestChars: text.length };
  }

  const { lines: collapsed, collapsedCount } = collapseRepeatedLines(cleaned.split("\n"));
  const logDigest = digestBuildOrTestLog(collapsed, maxDigestChars);
  if (logDigest && logDigest.length < originalChars) {
    return {
      applied: true,
      kind: "log",
      text: logDigest,
      originalChars,
      digestChars: logDigest.length,
    };
  }

  if (collapsedCount > 0) {
    const repeatedText = collapsed.join("\n");
    if (repeatedText.length < originalChars) {
      return {
        applied: true,
        kind: "repeated",
        text: repeatedText,
        originalChars,
        digestChars: repeatedText.length,
      };
    }
  }

  return { applied: false, kind: "none", text: rawText, originalChars, digestChars: originalChars };
}
