import { createStoredPreference } from "./stored-preference";

export const DIAGNOSTIC_LOGS_PREF_KEY = "rakazo.diagnosticLogs";
const DIAGNOSTIC_LOGS_DATA_KEY = "rakazo.diagnosticLogs.entries";
const MAX_CLIENT_ENTRIES = 250;
const MAX_STORAGE_BYTES = 60_000;
const MAX_MSG_CHARS = 320;
const IGNORED_BROWSER_NOISE =
  /^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i;

export type ClientDiagnosticLevel = "error" | "warn";

export interface ClientDiagnosticEntry {
  ts: string;
  level: ClientDiagnosticLevel;
  source: "window.error" | "unhandledrejection" | "console.error" | "console.warn" | "rpc";
  msg: string;
  where?: string;
}

export interface ClientIssueGroup {
  fingerprint: string;
  level: ClientDiagnosticLevel;
  source: ClientDiagnosticEntry["source"];
  count: number;
  firstSeen: string;
  lastSeen: string;
  sampleMsg: string;
  where?: string;
}

/** Auto-enabled by default; users can disable it in Settings -> General -> Diagnostics. */
export const diagnosticLogsPreference = createStoredPreference({
  key: DIAGNOSTIC_LOGS_PREF_KEY,
  parse: (raw) => raw !== "off",
  serialize: (enabled) => (enabled ? "on" : "off"),
});

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [
    /\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g,
    "[REDACTED_KEY]",
  ],
  [
    /((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*["']?)([^\s"',;}{]{4,})/gi,
    "$1[REDACTED]",
  ],
];

export function redactDiagnosticText(input: string): string {
  let text = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  const trimmed = text.trim();
  return trimmed.length <= MAX_MSG_CHARS ? trimmed : `${trimmed.slice(0, MAX_MSG_CHARS - 1)}…`;
}

function normalizeFingerprint(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\d{4,}/g, "<num>")
    .slice(0, 120);
}

let entries: ClientDiagnosticEntry[] = loadStoredEntries();
let installed = false;
let recording = false;

function loadStoredEntries(): ClientDiagnosticEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(DIAGNOSTIC_LOGS_DATA_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => typeof item?.msg !== "string" || !IGNORED_BROWSER_NOISE.test(item.msg))
      .slice(-MAX_CLIENT_ENTRIES);
  } catch {
    return [];
  }
}

function persistEntries(): void {
  if (typeof window === "undefined") return;
  try {
    let serialized = JSON.stringify(entries);
    while (serialized.length > MAX_STORAGE_BYTES && entries.length > 1) {
      entries = entries.slice(Math.ceil(entries.length * 0.25));
      serialized = JSON.stringify(entries);
    }
    window.localStorage.setItem(DIAGNOSTIC_LOGS_DATA_KEY, serialized);
  } catch {
    // Storage full or unavailable; keep in-memory ring bounded.
  }
}

export function recordDiagnosticIssue(entry: Omit<ClientDiagnosticEntry, "ts">): void {
  if (!diagnosticLogsPreference.get() || recording) return;
  recording = true;
  try {
    const next: ClientDiagnosticEntry = {
      ts: new Date().toISOString(),
      level: entry.level,
      source: entry.source,
      msg: redactDiagnosticText(entry.msg),
      ...(entry.where ? { where: redactDiagnosticText(entry.where) } : {}),
    };
    entries.push(next);
    if (entries.length > MAX_CLIENT_ENTRIES) {
      entries = entries.slice(entries.length - MAX_CLIENT_ENTRIES);
    }
    persistEntries();
  } finally {
    recording = false;
  }
}

export function getClientDiagnosticEntries(): ClientDiagnosticEntry[] {
  return [...entries];
}

export function clearClientDiagnosticEntries(): void {
  entries = [];
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(DIAGNOSTIC_LOGS_DATA_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
}

export function summarizeClientIssues(
  list: readonly ClientDiagnosticEntry[] = entries,
): ClientIssueGroup[] {
  const groups = new Map<string, ClientIssueGroup>();
  for (const item of list) {
    const fingerprint = `${item.level}|${item.source}|${normalizeFingerprint(item.msg)}`;
    const existing = groups.get(fingerprint);
    if (existing) {
      existing.count += 1;
      existing.lastSeen = item.ts;
      existing.sampleMsg = item.msg;
    } else {
      groups.set(fingerprint, {
        fingerprint,
        level: item.level,
        source: item.source,
        count: 1,
        firstSeen: item.ts,
        lastSeen: item.ts,
        sampleMsg: item.msg,
        ...(item.where ? { where: item.where } : {}),
      });
    }
  }
  return [...groups.values()].sort((a, b) => {
    if (a.level !== b.level) return a.level === "error" ? -1 : 1;
    if (b.count !== a.count) return b.count - a.count;
    return b.lastSeen.localeCompare(a.lastSeen);
  });
}

function formatConsoleArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
      if (typeof arg === "string") return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(" ");
}

/**
 * Installs lightweight global error/warning capture once per browser session.
 * Respects `diagnosticLogsPreference` live so turning it off stops recording immediately.
 */
export function installDiagnosticLogCapture(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("error", (event) => {
    const msg =
      event.error instanceof Error
        ? `${event.error.name}: ${event.error.message}`
        : event.message || "Uncaught window error";
    if (IGNORED_BROWSER_NOISE.test(msg)) return;
    const where = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined;
    recordDiagnosticIssue({ level: "error", source: "window.error", msg, where });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    let msg: string;
    if (reason instanceof Error) {
      msg = `${reason.name}: ${reason.message}`;
    } else if (typeof reason === "string" && reason.trim()) {
      msg = reason;
    } else if (reason !== undefined && reason !== null) {
      const formatted = formatConsoleArgs([reason]).trim();
      msg =
        formatted && formatted !== "{}"
          ? `Unhandled rejection: ${formatted}`
          : "Unhandled promise rejection";
    } else {
      msg = "Unhandled promise rejection";
    }
    recordDiagnosticIssue({ level: "error", source: "unhandledrejection", msg });
  });

  const originalError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    recordDiagnosticIssue({
      level: "error",
      source: "console.error",
      msg: formatConsoleArgs(args),
    });
    originalError(...args);
  };

  const originalWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    recordDiagnosticIssue({
      level: "warn",
      source: "console.warn",
      msg: formatConsoleArgs(args),
    });
    originalWarn(...args);
  };
}

export function buildExportableDiagnosticLog(serverBundle: unknown | null) {
  const clientList = getClientDiagnosticEntries();
  const clientSummary = summarizeClientIssues(clientList);
  const server = (serverBundle ?? null) as {
    issueIndex?: Array<{
      fingerprint: string;
      level: string;
      service: string;
      count: number;
      lastSeen: string;
      msg: string;
      errorMsg?: string;
    }>;
    recentRunErrors?: Array<unknown>;
  } | null;

  const clientErrors = clientList.filter((e) => e.level === "error").length;
  const clientWarnings = clientList.length - clientErrors;

  return {
    format: "rakazo-diagnostic-export-v1",
    exportedAt: new Date().toISOString(),
    clientUrl:
      typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}` : null,
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
    SCAN_SUMMARY: {
      clientErrors,
      clientWarnings,
      serverIssueGroups: server?.issueIndex?.length ?? 0,
      recentRunErrors: server?.recentRunErrors?.length ?? 0,
      topClientIssues: clientSummary.slice(0, 20),
      topServerIssues: (server?.issueIndex ?? []).slice(0, 20),
    },
    server: serverBundle,
    clientEvents: clientList,
  };
}
