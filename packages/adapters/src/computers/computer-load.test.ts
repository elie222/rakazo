import type {
  AdapterContext,
  ComputerRef,
  ProcessEvent,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  freshLoad,
  LOAD_MIN_INTERVAL_MS,
  LOAD_STALE_MS,
  measureComputerLoad,
  parseLoad,
  sampleComputerLoad,
} from "./computer-load.js";

const GIB = 1024 ** 3;
const context = { signal: new AbortController().signal } as AdapterContext;

const CGROUP_V2 = `cgroup v2
up0 1000.00
cpu0 5000000
up1 1001.00
cpu1 5500000
memtotal 16777216
memavailable 8000000
cgroupmem 3221225472
cgroupmax 4294967296
cgroupcache 1073741824
cgroupcpus 200000 100000
cpus 8
`;
const CGROUP_V1 = `cgroup v1
up0 1000.00
cpu0 5000000000
up1 1001.00
cpu1 5500000000
memtotal 16777216
memavailable 8000000
cgroupmem 3221225472
cgroupmax 4294967296
cgroupcache 1073741824
cgroupcpus 200000 100000
cpus 8
`;
const PROC = `cgroup proc
up0 50.00
cpu0 cpu  100 0 100 700 100 0 0 0 0 0
up1 51.00
cpu1 cpu  150 0 150 760 140 0 0 0 0 0
memtotal 8388608
memavailable 5242880
`;

function sandbox(events: ProcessEvent[] | Error) {
  const argv: string[][] = [];
  return {
    argv,
    provider: {
      async *execute(_computer: ComputerRef, request: { argv: string[] }) {
        argv.push(request.argv);
        if (events instanceof Error) throw events;
        yield* events;
      },
    } as unknown as SandboxProvider,
  };
}

describe("computer load", () => {
  it("reads a container's use and limits from its cgroup v2", () => {
    // 0.5 CPU-seconds in one second on a 2 CPU limit; memory is current minus reclaimable cache.
    expect(parseLoad(CGROUP_V2)).toEqual({
      cpuPercent: 25,
      memUsedBytes: 2 * GIB,
      memTotalBytes: 4 * GIB,
    });
  });

  it("reads a container's use and limits from its cgroup v1", () => {
    expect(parseLoad(CGROUP_V1)).toEqual({
      cpuPercent: 25,
      memUsedBytes: 2 * GIB,
      memTotalBytes: 4 * GIB,
    });
  });

  it("uses the machine's own counters when there is no cgroup", () => {
    // Busy 100 of 200 jiffies; 3 of 8 GiB in use.
    expect(parseLoad(PROC)).toEqual({
      cpuPercent: 50,
      memUsedBytes: 3 * GIB,
      memTotalBytes: 8 * GIB,
    });
  });

  it("falls back to the CPU count when the cgroup sets no quota and ignores no limit", () => {
    const v2 = CGROUP_V2.replace("cgroupcpus 200000 100000", "cgroupcpus max 100000").replace(
      "cgroupmax 4294967296",
      "cgroupmax max",
    );
    expect(parseLoad(v2)).toEqual({
      cpuPercent: 6,
      memUsedBytes: 2 * GIB,
      memTotalBytes: 16 * GIB,
    });
    const v1 = CGROUP_V1.replace("cgroupcpus 200000 100000", "cgroupcpus -1 100000").replace(
      "cgroupmax 4294967296",
      "cgroupmax 9223372036854771712",
    );
    expect(parseLoad(v1)).toEqual({
      cpuPercent: 6,
      memUsedBytes: 2 * GIB,
      memTotalBytes: 16 * GIB,
    });
  });

  it("says nothing for output it cannot trust or containers with unknown cgroups", () => {
    expect(parseLoad("")).toBeUndefined();
    expect(parseLoad("cgroup unknown\n")).toBeUndefined();
    expect(parseLoad(PROC.replace("cgroup proc", "cgroup unknown"))).toBeUndefined();
    expect(parseLoad(PROC.replace("up1 51.00", "up1 50.00"))).toBeUndefined();
    expect(parseLoad(PROC.replace(/memtotal.*\n/, ""))).toBeUndefined();
  });

  it("measures Linux computers and skips the user's own", async () => {
    const linux = sandbox([
      { type: "stdout", data: PROC },
      { type: "exit", code: 0 },
    ]);
    const ref = { id: "c", botId: "b", providerRef: "p" };
    expect(await measureComputerLoad(linux.provider, { ...ref, kind: "docker" }, context)).toEqual(
      parseLoad(PROC),
    );
    expect(linux.argv[0]?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(await measureComputerLoad(linux.provider, { ...ref, kind: "desktop" }, context)).toBe(
      undefined,
    );
    const failing = sandbox(new Error("gone"));
    expect(await measureComputerLoad(failing.provider, { ...ref, kind: "docker" }, context)).toBe(
      undefined,
    );
    const refused = sandbox([{ type: "exit", code: 1 }]);
    expect(await measureComputerLoad(refused.provider, { ...ref, kind: "docker" }, context)).toBe(
      undefined,
    );
  });

  describe("sampling", () => {
    const computer = { id: "c1", homeKey: "h", kind: "docker", providerRef: "p" };
    function deps(options: {
      sampledAt?: Date;
      storedProviderRef?: string;
      commitSampledAt?: Date;
      running?: number;
      leaseHeld?: boolean;
      leaseLost?: boolean;
    }) {
      const upsert = vi.fn(async () => ({}));
      const linux = sandbox([
        { type: "stdout", data: PROC },
        { type: "exit", code: 0 },
      ]);
      const queryRaw = vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings[0] ?? "";
        if (sql.includes('INSERT INTO "leases"')) return options.leaseHeld ? [] : [{ fence: 1n }];
        if (sql.includes('SELECT 1 FROM "leases"')) return options.leaseLost ? [] : [{ ok: 1 }];
        if (sql.includes('FROM "computers"'))
          return (options.running ?? 1) > 0 ? [{ id: computer.id }] : [];
        return [];
      });
      const storedProviderRef = options.storedProviderRef ?? computer.providerRef;
      const client = {
        $queryRaw: queryRaw,
        computerLoad: {
          findUnique: vi.fn(async () =>
            options.sampledAt
              ? { sampledAt: options.sampledAt, providerRef: storedProviderRef }
              : null,
          ),
          upsert,
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            $queryRaw: queryRaw,
            computerLoad: {
              findUnique: vi.fn(async () => {
                const at = options.commitSampledAt ?? options.sampledAt;
                return at ? { sampledAt: at, providerRef: storedProviderRef } : null;
              }),
              upsert,
            },
          }),
        ),
      };
      return {
        upsert,
        argv: linux.argv,
        deps: {
          sandbox: linux.provider,
          prisma: client as unknown as PrismaClient,
        },
      };
    }

    it("stores a reading of a running computer with its provider", async () => {
      const { deps: d, upsert } = deps({});
      expect(await sampleComputerLoad(d, computer, context)).toBe(true);
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { computerId: "c1" },
          update: expect.objectContaining({
            providerRef: "p",
            cpuPercent: 50,
            memUsedBytes: BigInt(3 * GIB),
          }),
        }),
      );
    });

    it("does not measure again while the same provider's reading is recent", async () => {
      const { deps: d, upsert, argv } = deps({ sampledAt: new Date() });
      expect(await sampleComputerLoad(d, computer, context)).toBe(false);
      expect(argv).toEqual([]);
      expect(upsert).not.toHaveBeenCalled();
      const old = deps({ sampledAt: new Date(Date.now() - LOAD_MIN_INTERVAL_MS - 1) });
      expect(await sampleComputerLoad(old.deps, computer, context)).toBe(true);
      const replaced = deps({ sampledAt: new Date(), storedProviderRef: "old-provider" });
      expect(await sampleComputerLoad(replaced.deps, computer, context)).toBe(true);
    });

    it("drops a reading of a machine that no longer runs", async () => {
      const { deps: d, upsert } = deps({ running: 0 });
      expect(await sampleComputerLoad(d, computer, context)).toBe(false);
      expect(upsert).not.toHaveBeenCalled();
    });

    it("skips sampling when another replica holds or wins the lease", async () => {
      const held = deps({ leaseHeld: true });
      expect(await sampleComputerLoad(held.deps, computer, context)).toBe(false);
      expect(held.argv).toEqual([]);
      expect(held.upsert).not.toHaveBeenCalled();

      const lost = deps({ leaseLost: true });
      expect(await sampleComputerLoad(lost.deps, computer, context)).toBe(false);
      expect(lost.upsert).not.toHaveBeenCalled();
    });

    it("does not overwrite a newer reading for the same provider", async () => {
      const { deps: d, upsert } = deps({ commitSampledAt: new Date(Date.now() + 60_000) });
      expect(await sampleComputerLoad(d, computer, context)).toBe(false);
      expect(upsert).not.toHaveBeenCalled();
    });

    it("never measures the user's own computer", async () => {
      const { deps: d, argv } = deps({});
      expect(await sampleComputerLoad(d, { ...computer, kind: "desktop" }, context)).toBe(false);
      expect(argv).toEqual([]);
    });

    it("measures once for concurrent callers", async () => {
      const { deps: d, argv } = deps({});
      const results = await Promise.all([
        sampleComputerLoad(d, computer, context),
        sampleComputerLoad(d, computer, context),
      ]);
      expect(results).toEqual([true, false]);
      expect(argv).toHaveLength(1);
    });
  });

  it("shows a reading only while it is fresh", () => {
    const stored = {
      cpuPercent: 10,
      memUsedBytes: 5n,
      memTotalBytes: 9n,
      sampledAt: new Date(1_000_000),
    };
    expect(freshLoad(stored, 1_000_000 + LOAD_STALE_MS)).toEqual({
      cpuPercent: 10,
      memUsedBytes: 5,
      memTotalBytes: 9,
    });
    expect(freshLoad(stored, 1_000_000 + LOAD_STALE_MS + 1)).toBeUndefined();
  });
});
