import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getLogger } from "@rakazo/logging";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import { AcpRequestError } from "./acp-connection.js";

/**
 * The CLI keeps each bot's conversation in a session of its own, which this worker continues on
 * the next turn so the CLI's context and prompt cache carry over. Rakazo's stored chat stays the
 * record: a session is only a cache of it, persisted best-effort on disk so worker restarts do not
 * force every bot to cold-start a fresh CLI conversation.
 */
export interface AgentSession {
  id: string;
  /** The working folder the session belongs to; the CLI finds its sessions by it. */
  cwd: string;
  /** Chat history ids the session has seen. */
  seen: Set<string>;
  /** For each history message, how many images of each hash the session has been sent. */
  imaged: Map<string, Map<string, number>>;
  /** Hashes of history entries without an id (summaries, recall) the session has seen. */
  context: Set<string>;
  /** Hashes of the replies this session wrote, told apart from replies written elsewhere. */
  replies: Set<string>;
  /** The latest command list the CLI advertised for this session. */
  canCompact?: boolean;
  /** Commands sent without their preceding history, until the next ordinary prompt. */
  compactCommands?: Set<string>;
  usedAt: number;
}

const SESSION_IDLE_MS = 7 * 24 * 60 * 60_000;
const MAX_SESSIONS = 500;
const STORE_VERSION = 1;

interface SerializedSession {
  id: string;
  cwd: string;
  seen: string[];
  imaged: Array<[string, Array<[string, number]>]>;
  context: string[];
  replies: string[];
  canCompact?: boolean;
  compactCommands?: string[];
  usedAt: number;
}

interface PersistedSessionStore {
  version: number;
  sessions: Array<[string, SerializedSession]>;
  repliedElsewhere: string[];
}

const sessions = new Map<string, AgentSession>();
/** Chats with a turn running on their session in this process. */
const busy = new Set<string>();
/** Chats where a turn replied in a session of its own, which the chat's session never saw. */
const repliedElsewhere = new Set<string>();

let loadedForPath: string | null | undefined;

function resolveStorePath(): string | null {
  const configured = process.env.RAKAZO_ACP_SESSIONS_FILE?.trim();
  if (configured !== undefined && configured.length > 0) {
    const lower = configured.toLowerCase();
    if (lower === "off" || lower === "false" || lower === "0") return null;
    return configured;
  }
  if (process.env.VITEST) return null;
  return join(homedir(), ".cache", "rakazo", "acp-sessions.json");
}

function hydrateSession(raw: unknown, now: number): AgentSession | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Partial<SerializedSession>;
  if (
    typeof item.id !== "string" ||
    typeof item.cwd !== "string" ||
    typeof item.usedAt !== "number" ||
    !Number.isFinite(item.usedAt) ||
    now - item.usedAt > SESSION_IDLE_MS
  ) {
    return undefined;
  }
  const imaged = new Map<string, Map<string, number>>();
  if (Array.isArray(item.imaged)) {
    for (const entry of item.imaged) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) {
        continue;
      }
      const counts = new Map<string, number>();
      for (const pair of entry[1]) {
        if (
          Array.isArray(pair) &&
          typeof pair[0] === "string" &&
          typeof pair[1] === "number" &&
          Number.isFinite(pair[1])
        ) {
          counts.set(pair[0], pair[1]);
        }
      }
      if (counts.size > 0) imaged.set(entry[0], counts);
    }
  }
  const compactCommands = Array.isArray(item.compactCommands)
    ? item.compactCommands.filter((v): v is string => typeof v === "string")
    : [];
  return {
    id: item.id,
    cwd: item.cwd,
    seen: new Set(Array.isArray(item.seen) ? item.seen.filter((v) => typeof v === "string") : []),
    imaged,
    context: new Set(
      Array.isArray(item.context) ? item.context.filter((v) => typeof v === "string") : [],
    ),
    replies: new Set(
      Array.isArray(item.replies) ? item.replies.filter((v) => typeof v === "string") : [],
    ),
    ...(typeof item.canCompact === "boolean" ? { canCompact: item.canCompact } : {}),
    ...(compactCommands.length > 0 ? { compactCommands: new Set(compactCommands) } : {}),
    usedAt: item.usedAt,
  };
}

function ensureLoaded(now = Date.now()): void {
  const path = resolveStorePath();
  if (loadedForPath === path) return;
  loadedForPath = path;
  if (!path || !existsSync(path)) return;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PersistedSessionStore>;
    if (parsed.version !== STORE_VERSION) return;
    if (Array.isArray(parsed.sessions)) {
      for (const entry of parsed.sessions) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        if (sessions.has(entry[0])) continue;
        const session = hydrateSession(entry[1], now);
        if (session) sessions.set(entry[0], session);
      }
      while (sessions.size > MAX_SESSIONS) {
        sessions.delete(sessions.keys().next().value!);
      }
    }
    if (Array.isArray(parsed.repliedElsewhere)) {
      for (const key of parsed.repliedElsewhere) {
        if (typeof key === "string") repliedElsewhere.add(key);
      }
      while (repliedElsewhere.size > MAX_SESSIONS) {
        repliedElsewhere.delete(repliedElsewhere.values().next().value!);
      }
    }
  } catch (error) {
    getLogger().warn("Could not read persisted ACP sessions; starting with an empty cache", {
      path,
      error,
    });
  }
}

/** Persists the current in-memory ACP session map atomically to disk when enabled. */
export function saveSessions(now = Date.now()): void {
  const path = resolveStorePath();
  if (!path) return;
  try {
    const serialized: Array<[string, SerializedSession]> = [];
    for (const [key, session] of sessions.entries()) {
      if (now - session.usedAt > SESSION_IDLE_MS) continue;
      serialized.push([
        key,
        {
          id: session.id,
          cwd: session.cwd,
          seen: [...session.seen],
          imaged: [...session.imaged.entries()].map(([msgId, map]) => [msgId, [...map.entries()]]),
          context: [...session.context],
          replies: [...session.replies],
          ...(typeof session.canCompact === "boolean" ? { canCompact: session.canCompact } : {}),
          ...(session.compactCommands && session.compactCommands.size > 0
            ? { compactCommands: [...session.compactCommands] }
            : {}),
          usedAt: session.usedAt,
        },
      ]);
    }
    const payload: PersistedSessionStore = {
      version: STORE_VERSION,
      sessions: serialized,
      repliedElsewhere: [...repliedElsewhere],
    };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    getLogger().warn("Could not persist ACP sessions to disk", { path, error });
  }
}

/** Clears in-memory session state and forces a reload on next access (tests only). */
export function resetSessionStoreForTest(): void {
  sessions.clear();
  busy.clear();
  repliedElsewhere.clear();
  loadedForPath = undefined;
}

/** Takes a chat's session for one turn; false when another turn has it. */
export function claimSession(key: string): boolean {
  if (busy.has(key)) return false;
  busy.add(key);
  return true;
}

export function releaseSession(key: string): void {
  busy.delete(key);
}

export function noteReplyElsewhere(key: string): void {
  ensureLoaded();
  repliedElsewhere.delete(key);
  repliedElsewhere.add(key);
  while (repliedElsewhere.size > MAX_SESSIONS) {
    repliedElsewhere.delete(repliedElsewhere.values().next().value!);
  }
  saveSessions();
}

/** Whether the chat's session lacks replies written elsewhere, clearing the note. */
export function takeReplyElsewhere(key: string): boolean {
  ensureLoaded();
  const had = repliedElsewhere.delete(key);
  if (had) saveSessions();
  return had;
}

export function sessionKey(agent: string, botId: string, threadId: string): string {
  return JSON.stringify([agent, botId, threadId]);
}

/** The session this bot's chat continues, if this process still has one. */
export function findSession(key: string, now = Date.now()): AgentSession | undefined {
  ensureLoaded(now);
  const session = sessions.get(key);
  if (!session) return undefined;
  if (now - session.usedAt > SESSION_IDLE_MS) {
    sessions.delete(key);
    saveSessions(now);
    return undefined;
  }
  return session;
}

export function keepSession(key: string, session: AgentSession): void {
  ensureLoaded();
  sessions.delete(key);
  sessions.set(key, session);
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  saveSessions();
}

export function forgetSession(key: string): void {
  ensureLoaded();
  if (sessions.delete(key)) saveSessions();
}

/** A new list replaces the previous list, including when a command is withdrawn. */
export function trackCompactSupport(support: Map<string, boolean>, id: unknown, commands: unknown) {
  if (typeof id === "string" && Array.isArray(commands)) {
    support.set(
      id,
      commands.some((command) => command?.name === "compact"),
    );
  }
}

/** JSON-RPC's invalid-params code, which agents answer an unknown session id with. */
const INVALID_PARAMS = -32602;

/**
 * Whether the CLI refused a resume because it has no such session: the protocol's invalid-params
 * answer, or a message saying so. Any other error is not a reason to drop the session.
 */
export function isMissingSession(
  error: unknown,
  descriptor: AcpAgentDescriptor,
): error is AcpRequestError {
  return (
    error instanceof AcpRequestError &&
    (error.code === INVALID_PARAMS ||
      /not\s*found|no such session|unknown session/i.test(error.message) ||
      descriptor.isMissingSession?.(error) === true)
  );
}
