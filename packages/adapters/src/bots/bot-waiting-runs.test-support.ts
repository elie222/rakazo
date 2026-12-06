import { vi } from "vitest";

export type FakeRun = {
  id: string;
  botId: string;
  spaceId: string;
  status: string;
  trigger: string;
  threadId: string | null;
  taskId?: string;
  userId?: string;
  computerUseStartedAt?: Date | null;
  leaseExpiresAt?: Date | null;
  thread?: { botId: string | null; group: { name: string } | null } | null;
};

type Where = Record<string, unknown>;

/** The Prisma filters run queries use, enough to tell which rows a query reaches. */
export function matchesWhere(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return (value as Where[]).some((part) => matchesWhere(row, part));
    if (key === "AND") return (value as Where[]).every((part) => matchesWhere(row, part));
    const field = row[key] ?? null;
    if (value === null || typeof value !== "object" || value instanceof Date)
      return sameValue(field, value);
    return Object.entries(value as Where).every(([operator, operand]) => {
      if (operator === "in") return (operand as unknown[]).some((item) => sameValue(field, item));
      if (operator === "notIn")
        return !(operand as unknown[]).some((item) => sameValue(field, item));
      if (operator === "not") return !sameValue(field, operand);
      if (operator === "gt") return field !== null && (field as Date) > (operand as Date);
      throw new Error(`fake run table: no ${operator} filter`);
    });
  });
}

function sameValue(a: unknown, b: unknown) {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return (a ?? null) === (b ?? null);
}

/**
 * Run rows and what ending them touches (steering, computer leases, events), for the real
 * run-ending helpers in @rakazo/db to work against. Tables the client already has are kept.
 */
export function addRunTables(
  client: Record<string, unknown>,
  input: {
    runs: FakeRun[];
    steering?: Array<{ id: string; runId: string | null }>;
    leases?: Array<{ runId: string; computerId: string; botId: string; expiresAt: Date }>;
    computers?: Array<{ id: string; homeKey: string; kind: string; providerRef: string | null }>;
    /** Runs at each row lock (a thread's or a computer's): what a person may do just then. */
    onLock?: (rowId: string, runs: FakeRun[]) => void;
  },
) {
  const runs = input.runs.map((run) => ({
    taskId: `task-${run.id}`,
    userId: "user_a",
    computerUseStartedAt: null,
    leaseExpiresAt: null,
    thread: null,
    ...run,
  }));
  let steering = [...(input.steering ?? [])];
  const leases = (input.leases ?? []).map((lease) => ({ fence: 1, ...lease }));
  const events: Array<{ threadId: string; type: string; runId: string | null; seq: number }> = [];
  const seqs = new Map<string, number>();
  const pick = (where: Where) => runs.filter((run) => matchesWhere(run, where));
  client.run = {
    ...(client.run as object),
    findFirst: vi.fn(async ({ where }: { where: Where }) => pick(where)[0] ?? null),
    findMany: vi.fn(async ({ where }: { where: Where }) => pick(where)),
    findUnique: vi.fn(
      async ({ where }: { where: { id: string } }) =>
        runs.find((run) => run.id === where.id) ?? null,
    ),
    updateManyAndReturn: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      const hit = pick(where);
      for (const run of hit) Object.assign(run, data);
      return hit.map((run) => ({ id: run.id }));
    }),
    updateMany: vi.fn(async () => ({ count: 0 })),
  };
  const none = { updateMany: vi.fn(async () => ({ count: 0 })) };
  client.attempt = none;
  client.task = none;
  client.externalEffect = {
    ...(client.externalEffect as object),
    deleteMany: vi.fn(async () => ({ count: 0 })),
    updateMany: vi.fn(async () => ({ count: 0 })),
  };
  client.secret ??= { deleteMany: vi.fn(async () => ({ count: 0 })) };
  client.message = { findMany: vi.fn(async () => []) };
  client.steeringMessage = {
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      const before = steering.length;
      steering = steering.filter((row) => !matchesWhere(row, where));
      return { count: before - steering.length };
    }),
  };
  client.computerExecutionLease = {
    findMany: vi.fn(async ({ where }: { where: Where }) =>
      leases.filter((lease) => matchesWhere(lease, where)),
    ),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      const hit = leases.filter((lease) => matchesWhere(lease, where));
      for (const lease of hit) Object.assign(lease, data);
      return { count: hit.length };
    }),
  };
  client.thread = {
    update: vi.fn(async ({ where }: { where: { id: string } }) => {
      seqs.set(where.id, (seqs.get(where.id) ?? 0) + 1);
      return { nextEventSeq: (seqs.get(where.id) ?? 0) + 1 };
    }),
  };
  client.event = {
    create: vi.fn(
      async ({
        data,
      }: {
        data: { threadId: string; type: string; runId?: string; seq: number };
      }) => {
        const event = { ...data, runId: data.runId ?? null, createdAt: new Date() };
        events.push(event);
        return event;
      },
    ),
  };
  client.computer = {
    ...(client.computer as object),
    findMany: vi.fn(async ({ where }: { where: Where }) =>
      (input.computers ?? []).filter((computer) => matchesWhere(computer, where)),
    ),
  };
  client.$queryRaw ??= vi.fn(async (_sql: TemplateStringsArray, rowId: string) => {
    input.onLock?.(rowId, runs);
    return [];
  });
  client.$transaction ??= (fn: (tx: unknown) => Promise<unknown>) => fn(client);
  return {
    status: (id: string) => runs.find((run) => run.id === id)?.status,
    steering: () => steering,
    leases,
    events,
  };
}
