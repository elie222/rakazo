import { lstat, readdir, readFile, rm, stat, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ConnectorTool } from "@rakazo/adapter-kit";

export const SYSTEM_RESOURCES_TOOL_NAME = "system_resources";
export const SYSTEM_CLEANUP_TOOL_NAME = "system_cleanup";

export interface DiskPartitionSummary {
  mount: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usedPercent: number;
}

export interface ContainerResourceSummary {
  name: string;
  state: string;
  status: string;
  memoryBytes?: number;
  memoryLimitBytes?: number;
  cpuPercent?: number;
}

export interface SystemResourcesSnapshot {
  collectedAt: string;
  hostname: string;
  uptimeSeconds: number;
  cpu: {
    cores: number;
    usagePercent: number;
    loadAvg1m: number;
    loadAvg5m: number;
    loadAvg15m: number;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usedPercent: number;
    swapTotalBytes: number;
    swapUsedBytes: number;
  };
  disks: DiskPartitionSummary[];
  containers: ContainerResourceSummary[];
}

export interface SystemCleanupResult {
  ok: boolean;
  freedBytes: number;
  freedMb: number;
  cachesCleaned: number;
  containersRemoved: number;
  imagesPruned: number;
  browserTabsClosed: number;
  actions: string[];
  resourcesAfter: SystemResourcesSnapshot;
}

export interface SystemResourcesOptions {
  supervisorUrl?: string;
  supervisorToken?: string;
  browserUrl?: string;
  diskMounts?: string[];
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

function parseMeminfo(text: string): {
  totalBytes: number;
  availableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
} | null {
  const vals = new Map<string, number>();
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB?/i.exec(line.trim());
    if (m?.[1] && m[2]) vals.set(m[1], Number(m[2]) * 1024);
  }
  const totalBytes = vals.get("MemTotal");
  if (!totalBytes || totalBytes <= 0) return null;
  const availableBytes =
    vals.get("MemAvailable") ??
    (vals.get("MemFree") ?? 0) + (vals.get("Buffers") ?? 0) + (vals.get("Cached") ?? 0);
  return {
    totalBytes,
    availableBytes: Math.min(totalBytes, Math.max(0, availableBytes)),
    swapTotalBytes: vals.get("SwapTotal") ?? 0,
    swapFreeBytes: vals.get("SwapFree") ?? 0,
  };
}

function parseCpuStat(text: string): { idle: number; total: number } | null {
  const first = text.split("\n").find((l) => l.startsWith("cpu "));
  if (!first) return null;
  const parts = first
    .trim()
    .split(/\s+/)
    .slice(1)
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n));
  if (parts.length < 4) return null;
  const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
  const total = parts.reduce((a, b) => a + b, 0);
  return { idle, total };
}

async function sampleCpuUsagePercent(): Promise<number> {
  try {
    const t1 = parseCpuStat(await readFile("/proc/stat", "utf8"));
    if (!t1) return 0;
    await new Promise((r) => setTimeout(r, 120));
    const t2 = parseCpuStat(await readFile("/proc/stat", "utf8"));
    if (!t2) return 0;
    const totalDiff = t2.total - t1.total;
    const idleDiff = t2.idle - t1.idle;
    if (totalDiff <= 0) return 0;
    return Math.round(((totalDiff - idleDiff) / totalDiff) * 1000) / 10;
  } catch {
    const load1 = os.loadavg()[0] ?? 0;
    const cores = Math.max(1, os.cpus().length);
    return Math.min(100, Math.round((load1 / cores) * 1000) / 10);
  }
}

async function collectDisks(mounts: string[]): Promise<DiskPartitionSummary[]> {
  const results: DiskPartitionSummary[] = [];
  const seenKey = new Set<string>();
  for (const mount of mounts) {
    try {
      const s = await statfs(mount);
      const totalBytes = Number(s.blocks) * Number(s.bsize);
      const freeBytes = Number(s.bavail) * Number(s.bsize);
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) continue;
      const usedBytes = Math.max(0, totalBytes - Number(s.bfree) * Number(s.bsize));
      // Deduplicate identical filesystems (e.g. if /data is on the same partition as /)
      const dedupKey = `${totalBytes}:${Math.round(freeBytes / (1024 * 1024 * 16))}`;
      if (seenKey.has(dedupKey) && mount !== "/") continue;
      seenKey.add(dedupKey);
      const usedPercent = Math.round((usedBytes / totalBytes) * 1000) / 10;
      results.push({ mount, totalBytes, usedBytes, freeBytes, usedPercent });
    } catch {
      // Mount may not exist in dev/CI
    }
  }
  return results;
}

async function fetchSupervisorContainers(
  options: SystemResourcesOptions,
): Promise<ContainerResourceSummary[]> {
  const baseUrl = options.supervisorUrl?.trim().replace(/\/+$/, "");
  const token = options.supervisorToken?.trim();
  if (!baseUrl || !token) return [];
  const fetchFn = options.fetchFn ?? fetch;
  try {
    const res = await fetchFn(`${baseUrl}/system/resources`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { containers?: ContainerResourceSummary[] };
    return Array.isArray(data.containers) ? data.containers : [];
  } catch {
    return [];
  }
}

export async function collectSystemResources(
  options: SystemResourcesOptions = {},
): Promise<SystemResourcesSnapshot> {
  const mounts = options.diskMounts ?? ["/", "/data"];
  const [cpuPercent, memText, disks, containers] = await Promise.all([
    sampleCpuUsagePercent(),
    readFile("/proc/meminfo", "utf8").catch(() => ""),
    collectDisks(mounts),
    fetchSupervisorContainers(options),
  ]);

  const parsedMem = memText ? parseMeminfo(memText) : null;
  const totalBytes = parsedMem?.totalBytes ?? os.totalmem();
  const availableBytes = parsedMem?.availableBytes ?? os.freemem();
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  const swapTotalBytes = parsedMem?.swapTotalBytes ?? 0;
  const swapUsedBytes = Math.max(0, swapTotalBytes - (parsedMem?.swapFreeBytes ?? 0));

  const [load1, load5, load15] = os.loadavg();
  return {
    collectedAt: new Date().toISOString(),
    hostname: os.hostname(),
    uptimeSeconds: Math.floor(os.uptime()),
    cpu: {
      cores: Math.max(1, os.cpus().length),
      usagePercent: cpuPercent,
      loadAvg1m: Math.round((load1 ?? 0) * 100) / 100,
      loadAvg5m: Math.round((load5 ?? 0) * 100) / 100,
      loadAvg15m: Math.round((load15 ?? 0) * 100) / 100,
    },
    memory: {
      totalBytes,
      usedBytes,
      availableBytes,
      usedPercent,
      swapTotalBytes,
      swapUsedBytes,
    },
    disks,
    containers,
  };
}

async function dirSizeBytes(targetPath: string, maxDepth = 4): Promise<number> {
  if (maxDepth < 0) return 0;
  try {
    const st = await stat(targetPath);
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    const entries = await readdir(targetPath);
    let total = 0;
    for (const entry of entries) {
      total += await dirSizeBytes(path.join(targetPath, entry), maxDepth - 1);
    }
    return total;
  } catch {
    return 0;
  }
}

async function cleanStaleTmpFiles(): Promise<{ freedBytes: number; count: number }> {
  let freedBytes = 0;
  let count = 0;
  const cutoffMs = Date.now() - 60 * 60 * 1000; // older than 1 hour
  try {
    const entries = await readdir("/tmp");
    for (const name of entries) {
      if (
        !name.startsWith("rakazo-") &&
        !name.startsWith("molipanda") &&
        !name.startsWith("playwright") &&
        !name.startsWith("chromium") &&
        !name.startsWith("puppeteer") &&
        !name.startsWith("vite-")
      ) {
        continue;
      }
      const full = path.join("/tmp", name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink()) continue;
        if (st.mtimeMs < cutoffMs) {
          const sz = await dirSizeBytes(full);
          await rm(full, { recursive: true, force: true });
          freedBytes += sz;
          count += 1;
        }
      } catch {
        // Ignore busy/unreadable entries
      }
    }
  } catch {
    // Ignore
  }
  return { freedBytes, count };
}

async function closeIdleBrowserTabs(
  browserUrl: string | undefined,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<number> {
  const base = browserUrl?.trim().replace(/\/+$/, "");
  if (!base) return 0;
  let closed = 0;
  try {
    const res = await fetchFn(`${base}/tabs`, {
      method: "GET",
      signal: signal ?? AbortSignal.timeout(4_000),
    });
    if (!res.ok) return 0;
    const data = (await res.json()) as { tabs?: Array<{ id?: string; tabId?: string }> };
    const tabs = Array.isArray(data.tabs) ? data.tabs : [];
    for (const tab of tabs) {
      const id = tab.id ?? tab.tabId;
      if (!id) continue;
      const del = await fetchFn(`${base}/tabs/${encodeURIComponent(id)}`, {
        method: "DELETE",
        signal: signal ?? AbortSignal.timeout(4_000),
      }).catch(() => null);
      if (del?.ok) closed += 1;
    }
  } catch {
    // Browser service optional
  }
  return closed;
}

export async function runSafeSystemCleanup(
  options: SystemResourcesOptions & {
    cleanCaches?: boolean;
    pruneDocker?: boolean;
    closeBrowserTabs?: boolean;
  } = {},
): Promise<SystemCleanupResult> {
  const cleanCaches = options.cleanCaches ?? true;
  const pruneDocker = options.pruneDocker ?? true;
  const closeBrowserTabs = options.closeBrowserTabs ?? true;
  const fetchFn = options.fetchFn ?? fetch;

  let freedBytes = 0;
  let cachesCleaned = 0;
  let containersRemoved = 0;
  let imagesPruned = 0;
  let browserTabsClosed = 0;
  const actions: string[] = [];

  if (cleanCaches) {
    const tmp = await cleanStaleTmpFiles();
    if (tmp.count > 0) {
      freedBytes += tmp.freedBytes;
      cachesCleaned += tmp.count;
      actions.push(
        `Removed ${tmp.count} stale temp cache item(s) in /tmp (${(tmp.freedBytes / (1024 * 1024)).toFixed(1)} MB)`,
      );
    }
  }

  if (closeBrowserTabs) {
    browserTabsClosed = await closeIdleBrowserTabs(options.browserUrl, fetchFn, options.signal);
    if (browserTabsClosed > 0) {
      actions.push(`Closed ${browserTabsClosed} idle browser tab(s)`);
    }
  }

  const baseUrl = options.supervisorUrl?.trim().replace(/\/+$/, "");
  const token = options.supervisorToken?.trim();
  if (baseUrl && token && (cleanCaches || pruneDocker)) {
    try {
      const res = await fetchFn(`${baseUrl}/system/cleanup`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ cleanCaches, pruneDocker }),
        signal: options.signal ?? AbortSignal.timeout(30_000),
      });
      if (res.ok) {
        const sup = (await res.json()) as {
          freedBytes?: number;
          cachesCleaned?: number;
          containersRemoved?: number;
          imagesPruned?: number;
          actions?: string[];
        };
        freedBytes += sup.freedBytes ?? 0;
        cachesCleaned += sup.cachesCleaned ?? 0;
        containersRemoved += sup.containersRemoved ?? 0;
        imagesPruned += sup.imagesPruned ?? 0;
        if (Array.isArray(sup.actions)) actions.push(...sup.actions);
      }
    } catch {
      // Supervisor cleanup optional if not running
    }
  }

  if (actions.length === 0) {
    actions.push(
      "System is already clean — no stale caches, dangling images, or idle sandbox containers found.",
    );
  }

  const resourcesAfter = await collectSystemResources(options);
  return {
    ok: true,
    freedBytes,
    freedMb: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
    cachesCleaned,
    containersRemoved,
    imagesPruned,
    browserTabsClosed,
    actions,
    resourcesAfter,
  };
}

export function buildSystemResourcesTools(): ConnectorTool[] {
  return [
    {
      name: SYSTEM_RESOURCES_TOOL_NAME,
      description:
        "Read live server system resources: CPU usage and load average, RAM/swap usage, free and used disk space (/ and /data), uptime, and running container memory usage.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: SYSTEM_CLEANUP_TOOL_NAME,
      description:
        "Safely clean up useless caches, stale temp files, dangling Docker images, exited/idle bot sandbox containers, and idle browser tabs to free disk space and RAM. Never stops or deletes core Rakazo services or user data.",
      inputSchema: {
        type: "object",
        properties: {
          cleanCaches: {
            type: "boolean",
            description: "Clean stale temp files and browser/package caches (default true).",
          },
          pruneDocker: {
            type: "boolean",
            description:
              "Remove dangling Docker images and stopped/orphan sandbox containers (default true).",
          },
          closeBrowserTabs: {
            type: "boolean",
            description: "Close idle tabs in MoliPanda browser to free RAM (default true).",
          },
        },
      },
    },
  ];
}

export async function runSystemResourcesTool(
  toolName: string,
  args: Record<string, unknown>,
  options: SystemResourcesOptions = {},
): Promise<string> {
  if (toolName === SYSTEM_RESOURCES_TOOL_NAME) {
    const snap = await collectSystemResources(options);
    return JSON.stringify(snap);
  }
  if (toolName === SYSTEM_CLEANUP_TOOL_NAME) {
    const res = await runSafeSystemCleanup({
      ...options,
      cleanCaches: typeof args.cleanCaches === "boolean" ? args.cleanCaches : true,
      pruneDocker: typeof args.pruneDocker === "boolean" ? args.pruneDocker : true,
      closeBrowserTabs: typeof args.closeBrowserTabs === "boolean" ? args.closeBrowserTabs : true,
    });
    return JSON.stringify(res);
  }
  return JSON.stringify({ ok: false, error: `Unknown system tool: ${toolName}` });
}
