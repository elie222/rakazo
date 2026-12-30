import { vi } from "vitest";
import type * as ComputerLifecycle from "../../computers/computer-lifecycle.js";
import type { ExecutorDeps } from "./executor-deps.js";

type Lease = { computerId: string; botId: string; runId: string };

/** A lease the fake grants, at fence 7. */
const fenced = async (_prisma: unknown, input: Lease) => ({ ...input, fence: 7 });

/**
 * Stands in for `computers/computer-lifecycle.js`, whose leases run real SQL. By default no
 * computer or screen lease is held and provisioning returns a desktop; `fenced` grants the screen
 * lease, and the run's computer lease, at fence 7. vi.mock is hoisted, so load this module inside
 * the factory:
 *
 *   vi.mock("../../computers/computer-lifecycle.js", async (importOriginal) =>
 *     (await import("./executor.test-support.js")).fakeComputerLifecycle(importOriginal));
 */
export async function fakeComputerLifecycle(
  importOriginal: () => Promise<unknown>,
  {
    fenced: fence = [],
    ...overrides
  }: { fenced?: Array<"screen" | "run"> } & Partial<typeof ComputerLifecycle> = {},
) {
  return {
    ...(await (importOriginal as () => Promise<typeof ComputerLifecycle>)()),
    acquireComputerExecutionLease: async () => null,
    waitForRunComputerLease: fence.includes("run") ? fenced : async () => null,
    acquireDedicatedScreenLeaseFence: fence.includes("screen") ? fenced : async () => null,
    provisionComputer: async () => ({ id: "computer-1", kind: "desktop" }),
    ...overrides,
  };
}

/** `$executeRaw` for a fake database: applies the saved-turn write to `rows`, ignores other SQL. */
export function fakeCheckpointWrite(rows: Array<{ idempotencyKey: string; result?: unknown }>) {
  return async (sql: TemplateStringsArray, result?: unknown, idempotencyKey?: unknown) => {
    if (!sql[0]?.includes("UPDATE external_effects SET result")) return 0;
    const row = rows.find((candidate) => candidate.idempotencyKey === idempotencyKey);
    if (!row) return 0;
    row.result = JSON.parse(String(result));
    return 1;
  };
}

const EMPTY_TABLE: Record<string, () => Promise<unknown>> = {
  findMany: async () => [],
  findFirst: async () => null,
  findUnique: async () => null,
  count: async () => 0,
  updateMany: async () => ({ count: 0 }),
  createMany: async () => ({ count: 0 }),
  deleteMany: async () => ({ count: 0 }),
};

// A single-row write to a table the test left empty fails, as the real client does.
const missingRow = (model: string, method: string) => async (): Promise<never> => {
  // P2025 is the code Prisma gives a must-exist read or write that found no row.
  throw Object.assign(
    new Error(`fakePrisma: ${model}.${method} found no row; give the test an implementation`),
    { code: "P2025" },
  );
};
const MISSING_ROW: Record<string, typeof missingRow> = {
  update: missingRow,
  delete: missingRow,
  findUniqueOrThrow: missingRow,
  findFirstOrThrow: missingRow,
};

/**
 * A fake Prisma client from the models a test cares about. Models and methods it leaves out
 * behave as empty tables, `$transaction` runs its work against the same fake, and raw queries
 * return no rows. Passing `calls` records every model call as `[model, method, args]`, and raw queries as
 * `["$queryRaw", "raw", args]`.
 */
export function fakePrisma<T extends object>(models: T, { calls }: { calls?: unknown[] } = {}): T {
  const table = (name: string, model: Record<string, unknown>) =>
    new Proxy(model, {
      get: (target, method) => {
        if (typeof method !== "string") return Reflect.get(target, method);
        const impl = (target[method] ??
          EMPTY_TABLE[method] ??
          MISSING_ROW[method]?.(name, method) ??
          (async () => ({}))) as (...args: unknown[]) => unknown;
        if (!calls) return impl;
        return async (...args: unknown[]) => {
          calls.push([name, method, args]);
          return impl(...args);
        };
      },
    });
  const prisma: T = new Proxy(models, {
    get: (target, key) => {
      if (typeof key !== "string") return Reflect.get(target, key);
      const model = (target as Record<string, unknown>)[key];
      if (key === "$transaction" && model === undefined) {
        return async (work: unknown) =>
          typeof work === "function" ? work(prisma) : Promise.all(work as unknown[]);
      }
      if (/^\$(?:query|execute)Raw/.test(key)) {
        const raw = (model ?? (async () => [])) as (...args: unknown[]) => unknown;
        if (!calls) return raw;
        return async (...args: unknown[]) => {
          calls.push([key, "raw", args]);
          return raw(...args);
        };
      }
      if (key.startsWith("$")) return model;
      return table(key, (model ?? {}) as Record<string, unknown>);
    },
  });
  return prisma;
}

/** A runtime that answers each attempt with `run`. */
export function fakeRuntime(run: (...args: never[]) => AsyncIterable<unknown>) {
  return { describe: () => ({ capabilities: { scripted: false } }), run };
}

/**
 * Executor dependencies with the defaults every executor test repeats: a headless computer, no
 * memory, a home that commits, and history that accepts every write. `overrides` replaces whole
 * entries.
 */
export function executorDeps(overrides: Record<string, unknown>): ExecutorDeps {
  return {
    sandbox: {
      describe: () => ({ capabilities: { graphical: false } }),
      async *exportWorkspace() {
        yield* [];
      },
    },
    home: { commit: vi.fn(async () => "fixture-revision") },
    memory: { read: async () => ({ documents: [] }) },
    memoryProviders: { resolve: async () => null },
    events: {
      append: vi.fn(async () => undefined),
      finalizeRun: vi.fn(async () => ({ continuationRunId: null })),
      pauseRunForTakeover: vi.fn(async () => false),
      notify: vi.fn(async () => undefined),
    },
    jobs: { enqueue: vi.fn(async () => undefined) },
    secrets: [],
    ...overrides,
  } as unknown as ExecutorDeps;
}
