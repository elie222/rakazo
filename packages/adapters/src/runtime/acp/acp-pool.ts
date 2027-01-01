import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import type { AcpConnection, AcpHandlers } from "./acp-connection.js";
import { AcpRequestError } from "./acp-connection.js";
import type { ToolServer } from "./acp-tool-server.js";

export interface IdlePoolConfig {
  idleMs: number;
  maxIdle: number;
}

export interface WarmAcpEntry {
  connection: AcpConnection;
  toolServer: ToolServer | undefined;
  files: string;
  sessionId: string;
  cwd: string;
  configHash: string;
  modelId: string;
  thinkingLevel: string;
  takesImages: boolean;
  endSession: string | undefined;
}

type PooledRecord = {
  agentId: string;
  entry: WarmAcpEntry;
  timer: ReturnType<typeof setTimeout>;
};

export const IDLE_ACP_HANDLERS: AcpHandlers = {
  onNotification() {},
  async onRequest(method) {
    if (method === "session/request_permission") {
      return { outcome: { outcome: "cancelled" } };
    }
    throw new AcpRequestError(method, -32601, "Method not found");
  },
};

export const IDLE_TOOL_CALL = async (): Promise<CallToolResult> => ({
  isError: true,
  content: [{ type: "text", text: "No active turn is running on this session." }],
});

const pool = new Map<string, PooledRecord>();
let exitHookRegistered = false;

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const { entry, timer } of pool.values()) {
      clearTimeout(timer);
      try {
        entry.connection.stop();
      } catch {
        // Process is exiting; best-effort child termination only.
      }
      try {
        rmSync(entry.files, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors during process exit.
      }
    }
    pool.clear();
  });
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Resolves effective idle pool limits for an agent descriptor, honoring env overrides. */
export function resolveIdlePoolConfig(
  descriptorPool: AcpAgentDescriptor["idlePool"],
): IdlePoolConfig | undefined {
  if (!descriptorPool) return undefined;
  const idleMs = parseNonNegativeInt(process.env.RAKAZO_ACP_IDLE_POOL_MS) ?? descriptorPool.idleMs;
  const maxIdle =
    parseNonNegativeInt(process.env.RAKAZO_ACP_IDLE_POOL_MAX) ?? descriptorPool.maxIdle;
  if (idleMs <= 0 || maxIdle <= 0) return undefined;
  return { idleMs, maxIdle };
}

export async function closeWarmEntry(entry: WarmAcpEntry): Promise<void> {
  entry.connection.stop();
  if (entry.toolServer) {
    await bestEffort("Close pooled agent CLI tool server", entry.toolServer.close());
  }
  await bestEffort(
    "Remove pooled agent CLI turn files",
    rm(entry.files, { recursive: true, force: true }),
  );
}

/** Takes a parked live connection for `key` if present and still alive. */
export function takeWarmConnection(key: string): WarmAcpEntry | undefined {
  const record = pool.get(key);
  if (!record) return undefined;
  clearTimeout(record.timer);
  pool.delete(key);
  if (!record.entry.connection.isAlive()) {
    void closeWarmEntry(record.entry);
    return undefined;
  }
  return record.entry;
}

/** Evicts and closes any parked connection for `key`. */
export function evictWarmConnection(key: string): void {
  const record = pool.get(key);
  if (!record) return;
  clearTimeout(record.timer);
  pool.delete(key);
  void closeWarmEntry(record.entry);
}

/** Parks a live, idle connection for reuse by the next turn of the same chat session. */
export function parkWarmConnection(
  agentId: string,
  key: string,
  entry: WarmAcpEntry,
  config: IdlePoolConfig,
): boolean {
  if (!entry.connection.isAlive() || config.idleMs <= 0 || config.maxIdle <= 0) {
    void closeWarmEntry(entry);
    return false;
  }
  ensureExitHook();
  evictWarmConnection(key);
  entry.connection.setHandlers(IDLE_ACP_HANDLERS);
  entry.toolServer?.setCall(IDLE_TOOL_CALL);

  const timer = setTimeout(() => {
    const current = pool.get(key);
    if (current?.entry !== entry) return;
    pool.delete(key);
    getLogger().info("Evicted idle agent CLI connection after TTL", {
      agent: agentId,
      sessionId: entry.sessionId,
      idleMs: config.idleMs,
    });
    void closeWarmEntry(entry);
  }, config.idleMs);
  timer.unref?.();

  pool.set(key, { agentId, entry, timer });

  void entry.connection.exited.then(() => {
    const current = pool.get(key);
    if (current?.entry !== entry) return;
    clearTimeout(current.timer);
    pool.delete(key);
    void closeWarmEntry(entry);
  });

  // Enforce per-agent LRU cap so idle processes cannot grow unbounded in memory.
  const sameAgentKeys: string[] = [];
  for (const [candidateKey, record] of pool.entries()) {
    if (record.agentId === agentId) sameAgentKeys.push(candidateKey);
  }
  while (sameAgentKeys.length > config.maxIdle) {
    const oldestKey = sameAgentKeys.shift()!;
    const oldest = pool.get(oldestKey);
    if (!oldest) continue;
    clearTimeout(oldest.timer);
    pool.delete(oldestKey);
    getLogger().info("Evicted oldest idle agent CLI connection due to pool limit", {
      agent: agentId,
      sessionId: oldest.entry.sessionId,
      maxIdle: config.maxIdle,
    });
    void closeWarmEntry(oldest.entry);
  }
  return true;
}

/** Closes every parked idle connection. Used in tests and clean shutdowns. */
export async function closeAllWarmConnections(): Promise<void> {
  const records = [...pool.values()];
  pool.clear();
  for (const { timer } of records) clearTimeout(timer);
  await Promise.all(records.map(({ entry }) => closeWarmEntry(entry)));
}

export function warmPoolSize(agentId?: string): number {
  if (!agentId) return pool.size;
  let count = 0;
  for (const record of pool.values()) {
    if (record.agentId === agentId) count += 1;
  }
  return count;
}
