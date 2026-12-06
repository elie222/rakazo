import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { assertLeaseHeld, LeaseHeldError, LeaseLostError, withLease } from "@rakazo/db";
import { runsLinuxCommands } from "./computer-disk.js";
import { toComputerRef } from "./screens/computer-support.js";

const MEASURE_TIMEOUT_MS = 8_000;
const LOAD_LEASE_TTL_MS = MEASURE_TIMEOUT_MS + 5_000;
/** A reading is not taken again sooner than this, however many people watch. */
export const LOAD_MIN_INTERVAL_MS = 10_000;
/** A reading older than this is no longer shown. */
export const LOAD_STALE_MS = 60_000;

export interface ComputerLoad {
  cpuPercent: number;
  memUsedBytes: number;
  memTotalBytes: number;
}

/**
 * Two readings one second apart, as `key value...` lines. Inside a container the cgroup (v2 or v1)
 * says what this computer uses and may use; on a machine of its own /proc is the computer's.
 * Containers without readable cgroup accounting report `unknown` so host `/proc` never leaks.
 */
const LOAD_SCRIPT = `
c=/sys/fs/cgroup; g=proc
if [ -r $c/cpu.stat ] && [ -r $c/memory.current ]; then
  g=v2
else
  ca=""; [ -r $c/cpuacct/cpuacct.usage ] && ca=$c/cpuacct
  [ -z "$ca" ] && [ -r $c/cpu,cpuacct/cpuacct.usage ] && ca=$c/cpu,cpuacct
  cp=$ca; [ -r $c/cpu/cpu.cfs_period_us ] && cp=$c/cpu
  cm=""; [ -r $c/memory/memory.usage_in_bytes ] && cm=$c/memory
  if [ -n "$ca" ] && [ -n "$cm" ]; then
    g=v1
  elif [ -f /.dockerenv ] || [ -f /run/.containerenv ] || grep -qE 'docker|kubepods|containerd|lxc|podman' /proc/1/cgroup 2>/dev/null; then
    echo "cgroup unknown"; exit 0
  fi
fi
up() { cut -d' ' -f1 /proc/uptime; }
cpu() {
  if [ $g = v2 ]; then sed -n 's/^usage_usec //p' $c/cpu.stat
  elif [ $g = v1 ]; then cat $ca/cpuacct.usage
  else head -1 /proc/stat
  fi
}
echo "cgroup $g"
echo "up0 $(up)"; echo "cpu0 $(cpu)"
sleep 1
echo "up1 $(up)"; echo "cpu1 $(cpu)"
echo "memtotal $(sed -n 's/^MemTotal: *\\([0-9]*\\).*/\\1/p' /proc/meminfo)"
echo "memavailable $(sed -n 's/^MemAvailable: *\\([0-9]*\\).*/\\1/p' /proc/meminfo)"
if [ $g = v2 ]; then
  echo "cgroupmem $(cat $c/memory.current)"
  echo "cgroupmax $(cat $c/memory.max 2>/dev/null)"
  echo "cgroupcache $(sed -n 's/^inactive_file //p' $c/memory.stat 2>/dev/null)"
  echo "cgroupcpus $(cat $c/cpu.max 2>/dev/null)"
  echo "cpus $(nproc)"
elif [ $g = v1 ]; then
  echo "cgroupmem $(cat $cm/memory.usage_in_bytes)"
  echo "cgroupmax $(cat $cm/memory.limit_in_bytes 2>/dev/null)"
  cache=$(sed -n 's/^total_inactive_file //p' $cm/memory.stat 2>/dev/null)
  [ -n "$cache" ] || cache=$(sed -n 's/^inactive_file //p' $cm/memory.stat 2>/dev/null)
  echo "cgroupcache $cache"
  echo "cgroupcpus $(cat $cp/cpu.cfs_quota_us 2>/dev/null) $(cat $cp/cpu.cfs_period_us 2>/dev/null)"
  echo "cpus $(nproc)"
fi
`;

/** The computer's CPU and memory use, or undefined where it is the user's own or cannot say. */
export async function measureComputerLoad(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  context: AdapterContext,
): Promise<ComputerLoad | undefined> {
  if (!runsLinuxCommands(computer.kind)) return undefined;
  let stdout = "";
  let exitCode: number | undefined;
  try {
    for await (const event of sandbox.execute(
      computer,
      { argv: ["sh", "-c", LOAD_SCRIPT], cwd: ".", timeoutMs: MEASURE_TIMEOUT_MS },
      { ...context, signal: deadlineSignal(MEASURE_TIMEOUT_MS, context.signal) },
    )) {
      if (event.type === "stdout") stdout += event.data;
      if (event.type === "exit") exitCode = event.code;
    }
  } catch {
    return undefined;
  }
  return exitCode === 0 ? parseLoad(stdout) : undefined;
}

const KIB = 1024;

function numbers(value: string | undefined): number[] {
  return (value?.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
}

/** Percent of the busy CPU time between two /proc/stat lines (user..steal; idle and iowait idle). */
function procCpuPercent(before: number[], after: number[]): number | undefined {
  if (before.length < 5 || after.length < 5) return undefined;
  const total = (fields: number[]) => fields.slice(0, 8).reduce((sum, field) => sum + field, 0);
  const idle = (fields: number[]) => (fields[3] ?? 0) + (fields[4] ?? 0);
  const elapsed = total(after) - total(before);
  return elapsed > 0 ? ((elapsed - (idle(after) - idle(before))) / elapsed) * 100 : undefined;
}

/** Reads what `LOAD_SCRIPT` prints; undefined when any number it needs is missing. */
export function parseLoad(output: string): ComputerLoad | undefined {
  const lines = new Map<string, string>();
  for (const line of output.split("\n")) {
    const [key, ...rest] = line.trim().split(" ");
    if (key) lines.set(key, rest.join(" "));
  }
  const mode = lines.get("cgroup");
  if (mode !== "v2" && mode !== "v1" && mode !== "proc") return undefined;
  const first = (key: string) => numbers(lines.get(key))[0];
  const [up0, up1] = [first("up0"), first("up1")];
  const [memTotalKib, memAvailableKib] = [first("memtotal"), first("memavailable")];
  if (up0 === undefined || up1 === undefined || up1 <= up0 || memTotalKib === undefined)
    return undefined;
  let cpu: number | undefined;
  let used: number | undefined;
  let total = memTotalKib * KIB;
  if (mode === "v2" || mode === "v1") {
    const [usage0, usage1] = [first("cpu0"), first("cpu1")];
    const [quota, period] = numbers(lines.get("cgroupcpus"));
    const cpus =
      quota !== undefined && quota > 0 && period !== undefined && period > 0
        ? quota / period
        : first("cpus");
    if (usage0 === undefined || usage1 === undefined || usage1 < usage0 || !cpus || cpus <= 0)
      return undefined;
    const unitPerSec = mode === "v1" ? 1e9 : 1e6;
    cpu = ((usage1 - usage0) / ((up1 - up0) * unitPerSec * cpus)) * 100;
    const current = first("cgroupmem");
    if (current === undefined) return undefined;
    used = current - (first("cgroupcache") ?? 0);
    const limit = first("cgroupmax");
    if (limit !== undefined && limit > 0 && limit < total) total = limit;
  } else {
    cpu = procCpuPercent(numbers(lines.get("cpu0")), numbers(lines.get("cpu1")));
    if (memAvailableKib !== undefined) used = (memTotalKib - memAvailableKib) * KIB;
  }
  if (cpu === undefined || used === undefined || total <= 0) return undefined;
  return {
    cpuPercent: Math.round(Math.min(100, Math.max(0, cpu))),
    memUsedBytes: Math.min(total, Math.max(0, Math.round(used))),
    memTotalBytes: Math.round(total),
  };
}

const sampling = new Set<string>();

/**
 * Reads a running computer's load and stores it, unless a reading for the same provider is
 * recent or another caller already holds the sampling turn. Returns whether a new reading was
 * stored, so the caller can tell open clients to read again.
 */
export async function sampleComputerLoad(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  computer: { id: string; homeKey: string; kind: string; providerRef: string | null },
  context: AdapterContext,
): Promise<boolean> {
  if (!computer.providerRef || !runsLinuxCommands(computer.kind) || sampling.has(computer.id))
    return false;
  const { providerRef } = computer;
  sampling.add(computer.id);
  try {
    try {
      return await withLease(
        deps.prisma,
        `computer-load:${computer.id}`,
        { ttlMs: LOAD_LEASE_TTL_MS, signal: context.signal },
        async (lease) => {
          const latest = await deps.prisma.computerLoad.findUnique({
            where: { computerId: computer.id },
            select: { sampledAt: true, providerRef: true },
          });
          if (
            latest &&
            latest.providerRef === providerRef &&
            Date.now() - latest.sampledAt.getTime() < LOAD_MIN_INTERVAL_MS
          )
            return false;
          const measuredAt = new Date();
          const load = await measureComputerLoad(deps.sandbox, toComputerRef(computer), {
            ...context,
            signal: lease.signal,
          });
          if (!load || lease.signal.aborted) return false;
          // Commit only while the lease still holds, the same machine still runs, and no newer
          // reading for that machine landed in the meantime.
          return deps.prisma.$transaction(async (tx) => {
            await assertLeaseHeld(tx, lease);
            const running = await tx.$queryRaw<{ id: string }[]>`
              SELECT "id" FROM "computers"
              WHERE "id" = ${computer.id}
                AND "state" = 'running'
                AND "providerRef" = ${providerRef}
              FOR SHARE
            `;
            if (running.length === 0) return false;
            const current = await tx.computerLoad.findUnique({
              where: { computerId: computer.id },
              select: { sampledAt: true, providerRef: true },
            });
            if (current && current.providerRef === providerRef && current.sampledAt >= measuredAt)
              return false;
            const reading = {
              providerRef,
              cpuPercent: load.cpuPercent,
              memUsedBytes: BigInt(load.memUsedBytes),
              memTotalBytes: BigInt(load.memTotalBytes),
              sampledAt: measuredAt,
            };
            await tx.computerLoad.upsert({
              where: { computerId: computer.id },
              create: { computerId: computer.id, ...reading },
              update: reading,
            });
            return true;
          });
        },
      );
    } catch (error) {
      if (error instanceof LeaseHeldError || error instanceof LeaseLostError) return false;
      throw error;
    }
  } finally {
    sampling.delete(computer.id);
  }
}

/** The stored reading while it is fresh. */
export function freshLoad(
  stored: { cpuPercent: number; memUsedBytes: bigint; memTotalBytes: bigint; sampledAt: Date },
  now = Date.now(),
): ComputerLoad | undefined {
  if (now - stored.sampledAt.getTime() > LOAD_STALE_MS) return undefined;
  return {
    cpuPercent: stored.cpuPercent,
    memUsedBytes: Number(stored.memUsedBytes),
    memTotalBytes: Number(stored.memTotalBytes),
  };
}
