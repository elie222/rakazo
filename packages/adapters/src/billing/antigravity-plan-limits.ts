import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { PlanLimitsStatus, PlanLimitWindow } from "@rakazo/contracts";
import { cliEnv } from "../cli-models/cli-process.js";
import { isPersonalCliHostEligible } from "../cli-models/personal-cli-connections.js";

const execFileAsync = promisify(execFile);

const PROFILE_DIRECTORY = ".rakazo-antigravity";
const CLI_TIMEOUT_MS = 15_000;
const CLI_MAX_BUFFER_BYTES = 256 * 1024;
const FRESH_MS = 60_000;
const FAILURE_RETRY_MS = 15_000;
const STALE_MS = 30 * 60_000;
const MAX_ENTRIES = 64;

const PERIOD_ORDER: Record<PlanLimitWindow["period"], number> = {
  session: 0,
  week: 1,
  month: 2,
};

export interface AntigravityPlanGroup {
  slug: string;
  label: string;
  windows: PlanLimitWindow[];
}

export type AntigravityPlanLimitsReading = {
  status: PlanLimitsStatus;
  fetchedAt: string | null;
  groups: AntigravityPlanGroup[];
};

export type AntigravityUsageLoader = () => Promise<AntigravityPlanGroup[]>;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("schema");
  return value as Record<string, unknown>;
}

function periodForWindow(value: unknown): PlanLimitWindow["period"] | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (
    normalized === "5h" ||
    normalized === "session" ||
    normalized === "five_hour" ||
    normalized.includes("5h")
  ) {
    return "session";
  }
  if (normalized === "weekly" || normalized === "week" || normalized === "7d") {
    return "week";
  }
  if (normalized === "monthly" || normalized === "month" || normalized === "30d") {
    return "month";
  }
  return null;
}

function usedPercentFromRemaining(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("schema");
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round((1 - clamped) * 10_000) / 100;
}

function resetTime(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function slugify(name: string, seen: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "group";
  let candidate = base;
  let suffix = 2;
  while (seen.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  seen.add(candidate);
  return candidate;
}

/** Parses `agy usage --json` output into one allowance group per quota pool. */
export function parseAntigravityPlanLimits(payload: unknown): AntigravityPlanGroup[] {
  const body = record(payload);
  if (typeof body.status === "string" && body.status.toUpperCase() !== "SUCCESS") {
    throw new Error("status");
  }
  const command = record(body.command);
  const data = record(command.data);
  if (!Array.isArray(data.groups)) throw new Error("schema");

  const groups: AntigravityPlanGroup[] = [];
  const seenSlugs = new Set<string>();
  for (const rawGroup of data.groups) {
    const group = record(rawGroup);
    const label = typeof group.name === "string" ? group.name.trim() : "";
    if (!label || !Array.isArray(group.buckets)) continue;

    const byPeriod = new Map<PlanLimitWindow["period"], PlanLimitWindow>();
    for (const rawBucket of group.buckets) {
      const bucket = record(rawBucket);
      const period = periodForWindow(bucket.window);
      if (!period) continue;
      const parsed: PlanLimitWindow = {
        period,
        usedPercent: usedPercentFromRemaining(bucket.remaining_fraction),
        resetsAt: resetTime(bucket.reset_time),
      };
      const existing = byPeriod.get(period);
      if (!existing || parsed.usedPercent > existing.usedPercent) {
        byPeriod.set(period, parsed);
      }
    }
    const windows = [...byPeriod.values()].sort(
      (a, b) => PERIOD_ORDER[a.period] - PERIOD_ORDER[b.period],
    );
    if (!windows.length) continue;
    groups.push({ slug: slugify(label, seenSlugs), label, windows });
  }
  if (!groups.length) throw new Error("empty");
  return groups;
}

/**
 * Runs `agy usage --json` against Rakazo's private Antigravity profile.
 * `agy usage` does not accept `--gemini-dir` and always reads `$HOME/.gemini`, so it runs with
 * a disposable `$HOME` whose `.gemini` symlink points at `~/.rakazo-antigravity`.
 */
export async function readAntigravityCliUsage(): Promise<AntigravityPlanGroup[]> {
  if (!isPersonalCliHostEligible()) throw new Error("host ineligible");
  const realHome = homedir();
  const profileDir = join(realHome, PROFILE_DIRECTORY);
  if (!existsSync(profileDir)) throw new Error("profile missing");

  const env = cliEnv(process.env);
  const cliBinDir = join(realHome, ".antigravity", "antigravity", "bin");
  const pathKey =
    process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
  const parts = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
  if (!parts.includes(cliBinDir)) {
    env[pathKey] = [...parts, cliBinDir].join(delimiter);
  }

  const tmpHome = await mkdtemp(join(tmpdir(), "rakazo-agy-usage-"));
  try {
    await symlink(profileDir, join(tmpHome, ".gemini"));
    env.HOME = tmpHome;
    const { stdout } = await execFileAsync("agy", ["usage", "--json"], {
      env,
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: CLI_MAX_BUFFER_BYTES,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    return parseAntigravityPlanLimits(JSON.parse(stdout));
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
}

type Entry = {
  groups: AntigravityPlanGroup[];
  readAt: number;
  retryAt: number;
  refreshAt: number;
  stale: boolean;
};

/** Cached, in-flight deduplicated reader for Antigravity CLI quota pools. */
export class AntigravityPlanLimitsReader {
  private readonly cache = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<AntigravityPlanLimitsReading>>();

  constructor(
    private readonly load: AntigravityUsageLoader = readAntigravityCliUsage,
    private readonly now: () => number = Date.now,
    private readonly hostEligible: () => boolean = isPersonalCliHostEligible,
  ) {}

  async readSnapshot(
    key: string,
    opts?: { refresh?: boolean },
  ): Promise<AntigravityPlanLimitsReading | null> {
    if (!this.hostEligible()) return null;
    const now = this.now();
    const cached = this.cache.get(key);
    if (cached) {
      const waitUntil = opts?.refresh ? cached.refreshAt : cached.retryAt;
      if (waitUntil > now) return this.snapshot(cached, now);
    }
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const task = this.load()
      .then(
        (groups): AntigravityPlanLimitsReading => {
          const at = this.now();
          if (groups.length) {
            this.store(key, {
              groups,
              readAt: at,
              retryAt: at + FRESH_MS,
              refreshAt: at + FAILURE_RETRY_MS,
              stale: false,
            });
            return { status: "ok", fetchedAt: new Date(at).toISOString(), groups };
          }
          return this.fail(key, at);
        },
        (): AntigravityPlanLimitsReading => this.fail(key, this.now()),
      )
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  private fail(key: string, at: number): AntigravityPlanLimitsReading {
    const previous = this.cache.get(key);
    if (previous?.groups.length && at - previous.readAt < STALE_MS) {
      this.store(key, {
        ...previous,
        retryAt: at + FAILURE_RETRY_MS,
        refreshAt: at + FAILURE_RETRY_MS,
        stale: true,
      });
      return {
        status: "stale",
        fetchedAt: new Date(previous.readAt).toISOString(),
        groups: previous.groups,
      };
    }
    this.store(key, {
      groups: [],
      readAt: 0,
      retryAt: at + FAILURE_RETRY_MS,
      refreshAt: at + FAILURE_RETRY_MS,
      stale: true,
    });
    return { status: "unavailable", fetchedAt: null, groups: [] };
  }

  private snapshot(entry: Entry, now: number): AntigravityPlanLimitsReading {
    if (!entry.groups.length || entry.readAt <= 0 || now - entry.readAt >= STALE_MS) {
      return { status: "unavailable", fetchedAt: null, groups: [] };
    }
    return {
      status: entry.stale || now - entry.readAt >= FRESH_MS ? "stale" : "ok",
      fetchedAt: new Date(entry.readAt).toISOString(),
      groups: entry.groups,
    };
  }

  private store(key: string, entry: Entry) {
    this.cache.delete(key);
    if (this.cache.size >= MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, entry);
  }
}
