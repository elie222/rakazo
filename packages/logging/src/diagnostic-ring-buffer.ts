import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EmitLevel, LogEvent, LogSink } from "./types.js";

export const DEFAULT_DIAGNOSTIC_LOG_CAPACITY = 256;
export const MAX_SHARED_DIAGNOSTIC_ENTRIES = 400;
const MAX_SHARED_LOG_BYTES = 256 * 1024;
const COMPACT_EVERY_WRITES = 64;
const MAX_FIELD_CHARS = 320;
const MAX_STACK_LINES = 4;

export interface DiagnosticLogEntry {
  ts: string;
  level: EmitLevel;
  service: string;
  msg: string;
  op?: string;
  code?: string;
  errorName?: string;
  errorMsg?: string;
  stackTop?: string;
  meta?: Record<string, string>;
}

export interface DiagnosticIssueSummary {
  fingerprint: string;
  level: EmitLevel;
  service: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  sample: DiagnosticLogEntry;
}

function clip(value: unknown, max = MAX_FIELD_CHARS): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function clipScalar(value: unknown, max = 64): string | undefined {
  if (typeof value === "string") return clip(value, max);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function compactStack(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const lines = stack
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_STACK_LINES);
  if (lines.length === 0) return undefined;
  return clip(lines.join(" | "), MAX_FIELD_CHARS);
}

/**
 * Resolves the shared cross-service diagnostic JSONL file path inside DATA_DIR.
 * All containers mounting the shared appdata volume (api, worker, supervisor)
 * automatically stream warnings, errors, and failed tool calls here.
 */
export function resolveSharedDiagnosticLogPath(dataDir?: string): string | undefined {
  const trimmed = dataDir?.trim();
  if (!trimmed) return undefined;
  return path.join(trimmed, "diagnostics", "events.jsonl");
}

function isDiagnosticLogEntry(value: unknown): value is DiagnosticLogEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.ts === "string" &&
    typeof rec.level === "string" &&
    typeof rec.service === "string" &&
    typeof rec.msg === "string"
  );
}

/**
 * Reads the most recent cross-service diagnostic entries from the shared JSONL log.
 * Silently ignores missing files or partially written lines.
 */
export function readSharedDiagnosticEntries(
  dataDir?: string,
  limit = MAX_SHARED_DIAGNOSTIC_ENTRIES,
): DiagnosticLogEntry[] {
  const filePath = resolveSharedDiagnosticLogPath(dataDir);
  if (!filePath || limit <= 0) return [];
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const lines = raw.split("\n");
  const parsed: DiagnosticLogEntry[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item: unknown = JSON.parse(trimmed);
      if (isDiagnosticLogEntry(item)) parsed.push(item);
    } catch {
      // Ignore partial/truncated line from concurrent append
    }
  }
  return parsed.length > limit ? parsed.slice(parsed.length - limit) : parsed;
}

/**
 * Merges two diagnostic entry lists (e.g. in-memory ring buffer + shared cross-service
 * JSONL log), deduplicating identical events and returning them in chronological order.
 */
export function mergeDiagnosticEntries(
  primary: readonly DiagnosticLogEntry[],
  secondary: readonly DiagnosticLogEntry[],
  limit = MAX_SHARED_DIAGNOSTIC_ENTRIES,
): DiagnosticLogEntry[] {
  const seen = new Set<string>();
  const combined: DiagnosticLogEntry[] = [];
  for (const entry of [...secondary, ...primary]) {
    const key = `${entry.ts}|${entry.service}|${entry.level}|${entry.op ?? ""}|${entry.msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(entry);
  }
  combined.sort((a, b) => a.ts.localeCompare(b.ts));
  return combined.length > limit ? combined.slice(combined.length - limit) : combined;
}

/**
 * Fixed-capacity O(1) circular ring buffer for warning/error/failed-tool log events.
 * Uses a pre-bounded backing array so memory usage stays constant (~150 KB max)
 * regardless of process uptime, with optional bounded cross-service JSONL persistence.
 */
export class DiagnosticRingBuffer implements LogSink {
  private readonly capacity: number;
  private readonly slots: Array<DiagnosticLogEntry | undefined>;
  private head = 0;
  private count = 0;
  private droppedTotal = 0;
  private persistPath: string | undefined;
  private persistDirReady = false;
  private persistedWrites = 0;

  constructor(capacity = DEFAULT_DIAGNOSTIC_LOG_CAPACITY, options?: { persistPath?: string }) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this.slots = new Array<DiagnosticLogEntry | undefined>(this.capacity);
    this.persistPath = options?.persistPath?.trim() || undefined;
  }

  /** Configures (or clears) the shared cross-service JSONL persistence path. */
  configurePersistence(filePath: string | undefined): void {
    const next = filePath?.trim() || undefined;
    if (next !== this.persistPath) {
      this.persistPath = next;
      this.persistDirReady = false;
      this.persistedWrites = 0;
    }
  }

  write(event: LogEvent): void {
    const isToolError = event["tool.outcome"] === "error";
    if (event.level !== "warn" && event.level !== "error" && !event.error && !isToolError) return;
    // Skip non-blocking row-security audit logs (e.g. Session/User auth lookups)
    // so diagnostic exports stay focused on actionable failures.
    if (event.logOnly === true) return;
    const op = clip(
      event["rpc.path"] ??
        event["http.route"] ??
        event["job.name"] ??
        event["job.type"] ??
        event.browserOp ??
        event.tool,
      120,
    );
    const code = clip(event.error?.code ?? event["error.code"], 64);
    const errorName = clip(event.error?.name ?? event["run.failure"], 80);
    const errorMsg = clip(event.error?.message ?? event.reason ?? event["error.detail"]);
    const stackTop = compactStack(event.error?.stack);
    const meta: Record<string, string> = {};
    const provider = clip(event["model.provider"] ?? event.primaryProvider, 64);
    const modelId = clip(event["model.id"] ?? event.primaryModel, 120);
    if (provider && modelId) meta.model = `${provider}/${modelId}`;
    else if (modelId) meta.model = modelId;
    const botId = clip(event["bot.id"], 64);
    if (botId) meta.botId = botId;
    const runId = clip(event["run.id"] ?? event.runId, 64);
    if (runId) meta.runId = runId;
    const spaceId = clip(event["space.id"], 64);
    if (spaceId) meta.spaceId = spaceId;
    const threadId = clip(event["thread.id"], 64);
    if (threadId) meta.threadId = threadId;
    const toolName = clip(event.tool, 120);
    if (toolName) meta.tool = toolName;
    const outcome = clip(event["tool.outcome"], 32);
    if (outcome) meta.outcome = outcome;
    const durationMs = clipScalar(event["tool.duration_ms"], 32);
    if (durationMs) meta.durationMs = durationMs;
    const browserOp = clip(event.browserOp, 64);
    if (browserOp) meta.browserOp = browserOp;
    const httpStatus = clipScalar(event.status ?? event["http.status"], 16);
    if (httpStatus) meta.status = httpStatus;
    const host = clip(event.host, 120);
    if (host) meta.host = host;

    const entry: DiagnosticLogEntry = {
      ts: event.timestamp,
      level: isToolError && event.level === "info" ? "warn" : event.level,
      service: event["service.name"],
      msg: clip(event.message) ?? "",
      ...(op ? { op } : {}),
      ...(code ? { code } : {}),
      ...(errorName ? { errorName } : {}),
      ...(errorMsg ? { errorMsg } : {}),
      ...(stackTop ? { stackTop } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };
    this.slots[this.head] = entry;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count += 1;
    } else {
      this.droppedTotal += 1;
    }
    this.persistEntry(entry);
  }

  private persistEntry(entry: DiagnosticLogEntry): void {
    if (!this.persistPath) return;
    try {
      if (!this.persistDirReady) {
        mkdirSync(path.dirname(this.persistPath), { recursive: true });
        this.persistDirReady = true;
      }
      appendFileSync(this.persistPath, `${JSON.stringify(entry)}\n`, "utf8");
      this.persistedWrites += 1;
      if (this.persistedWrites >= COMPACT_EVERY_WRITES) {
        this.persistedWrites = 0;
        this.compactPersistedLog();
      }
    } catch {
      // Persistence is strictly best-effort; never interrupt request/worker execution.
    }
  }

  private compactPersistedLog(): void {
    if (!this.persistPath) return;
    try {
      const st = statSync(this.persistPath);
      if (st.size <= MAX_SHARED_LOG_BYTES) return;
      const lines = readFileSync(this.persistPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0);
      if (lines.length <= MAX_SHARED_DIAGNOSTIC_ENTRIES) return;
      const kept = lines.slice(lines.length - MAX_SHARED_DIAGNOSTIC_ENTRIES);
      writeFileSync(this.persistPath, `${kept.join("\n")}\n`, "utf8");
    } catch {
      // Ignore compaction races across containers.
    }
  }

  /** Returns captured entries in chronological order (oldest first). */
  snapshot(limit?: number): DiagnosticLogEntry[] {
    if (this.count === 0) return [];
    const take = limit === undefined ? this.count : Math.min(this.count, Math.max(0, limit));
    const startOffset = this.count - take;
    const oldestIndex = (this.head - this.count + this.capacity) % this.capacity;
    const result: DiagnosticLogEntry[] = new Array(take);
    for (let i = 0; i < take; i += 1) {
      result[i] = this.slots[(oldestIndex + startOffset + i) % this.capacity]!;
    }
    return result;
  }

  /** Groups identical issues by fingerprint for instant bug triage. */
  summarizeIssues(
    entries: readonly DiagnosticLogEntry[] = this.snapshot(),
  ): DiagnosticIssueSummary[] {
    const groups = new Map<string, DiagnosticIssueSummary>();
    for (const entry of entries) {
      const fingerprint = [
        entry.level,
        entry.service,
        entry.op ?? "-",
        entry.code ?? entry.errorName ?? "-",
        normalizeFingerprintText(entry.errorMsg ?? entry.msg),
      ].join("|");
      const existing = groups.get(fingerprint);
      if (existing) {
        existing.count += 1;
        existing.lastSeen = entry.ts;
        existing.sample = entry;
      } else {
        groups.set(fingerprint, {
          fingerprint,
          level: entry.level,
          service: entry.service,
          count: 1,
          firstSeen: entry.ts,
          lastSeen: entry.ts,
          sample: entry,
        });
      }
    }
    return [...groups.values()].sort((a, b) => {
      if (a.level !== b.level) return a.level === "error" ? -1 : 1;
      if (b.count !== a.count) return b.count - a.count;
      return b.lastSeen.localeCompare(a.lastSeen);
    });
  }

  stats(): { capacity: number; stored: number; evicted: number } {
    return { capacity: this.capacity, stored: this.count, evicted: this.droppedTotal };
  }

  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.droppedTotal = 0;
  }
}

function normalizeFingerprintText(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\d{4,}/g, "<num>")
    .slice(0, 120);
}

const sharedBuffer = new DiagnosticRingBuffer(DEFAULT_DIAGNOSTIC_LOG_CAPACITY);

export function getDiagnosticRingBuffer(): DiagnosticRingBuffer {
  return sharedBuffer;
}
