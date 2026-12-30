import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resumeRoutinesAfterRestore } from "./routine-resume.js";

type Row = {
  id: string;
  botId: string;
  userId: string;
  spaceId: string;
  crons: string[];
  timezone: string;
  watch: unknown;
  active: boolean;
  nextRunAt: Date | null;
  resumeOnRestore: boolean;
};

function routine(id: string, patch: Partial<Row> = {}): Row {
  return {
    id,
    botId: "bot-1",
    userId: "user-1",
    spaceId: "space-1",
    crons: ["0 9 * * *"],
    timezone: "UTC",
    watch: null,
    active: false,
    nextRunAt: null,
    resumeOnRestore: true,
    ...patch,
  };
}

type Where = {
  botId: { in: string[] };
  userId: string;
  resumeOnRestore: boolean;
  id?: string;
};

function fixture(rows: Row[], archivedBots: string[] = []) {
  const matches = (row: Row, where: Where) =>
    where.botId.in.includes(row.botId) &&
    row.userId === where.userId &&
    row.resumeOnRestore === where.resumeOnRestore &&
    !archivedBots.includes(row.botId) &&
    (where.id === undefined || row.id === where.id);
  const lock = vi.fn(async (_query: TemplateStringsArray, _rows: { sql: string }) => []);
  const tx = {
    $queryRaw: lock,
    routine: {
      findFirst: vi.fn(
        async ({ where, select }: { where: Where; select: Record<string, unknown> }) => {
          const row = rows.find((row) => matches(row, where));
          return row
            ? Object.fromEntries(Object.entries(row).filter(([key]) => select[key]))
            : null;
        },
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) =>
        Object.assign(rows.find((row) => row.id === where.id)!, data),
      ),
    },
  };
  const prisma = {
    routine: {
      findMany: vi.fn(async ({ where }: { where: Where }) =>
        rows.filter((row) => matches(row, where)),
      ),
    },
    $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) => work({ ...tx })),
  } as unknown as PrismaClient;
  const enqueueIn = vi.fn(async () => undefined);
  const publishSpaceChange = vi.fn(async () => undefined);
  const deps = {
    prisma,
    jobs: { enqueueIn } as unknown as JobPublisher,
    events: { publishSpaceChange },
  };
  return { deps, tx, lock, enqueueIn, publishSpaceChange };
}

describe("resumeRoutinesAfterRestore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T08:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.skipIf(process.platform !== "linux")(
    "leaves inbound routines with an invalid inherited model paused without suppressing a timer on restore",
    async () => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      const inbound = {
        ...routine("inbound"),
        subscriptions: [{ kind: "webhook" }],
        modelProvider: null,
        bot: { modelProvider: null },
      };
      const botEvent = {
        ...inbound,
        id: "bot-event",
        crons: [],
        subscriptions: [{ kind: "event", botId: "bot-2", topic: "server.disk.measured" }],
      };
      const appEvent = {
        ...inbound,
        id: "app-event",
        crons: [],
        subscriptions: [
          {
            kind: "app",
            provider: "fake",
            app: "mail",
            event: "message.received",
            accountId: "acc-1",
          },
        ],
      };
      const timer = routine("timer");
      const { deps, tx, lock, enqueueIn } = fixture([inbound, botEvent, appEvent, timer]);
      Object.assign(tx, {
        spacePolicy: { findUnique: async () => null },
        spaceMember: { findUnique: async () => null },
        spaceSettingOverride: { findUnique: async () => null },
        userModelRoleChoice: {
          findMany: async () => [
            { role: "main", provider: "antigravity-cli", modelId: "chosen", position: 0 },
          ],
        },
      });
      try {
        await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);
        expect(lock).toHaveBeenCalledBefore(tx.routine.findFirst);
        expect(lock.mock.calls[0]?.[1].sql).toContain('FROM "bots"');
        expect(lock.mock.calls[1]?.[1].sql).toContain('FROM "routines"');
        for (const [query] of lock.mock.calls) expect(query.join("")).toContain("FOR UPDATE");
        expect(inbound).toMatchObject({ active: false, resumeOnRestore: false, nextRunAt: null });
        expect(botEvent).toMatchObject({ active: false, resumeOnRestore: false, nextRunAt: null });
        expect(appEvent).toMatchObject({ active: false, resumeOnRestore: false, nextRunAt: null });
        expect(timer.active).toBe(true);
        expect(enqueueIn).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("turns a marked timer routine back on at its next occurrence, with its wakeup in the same transaction", async () => {
    const daily = routine("daily");
    const { deps, tx, lock, enqueueIn, publishSpaceChange } = fixture([daily]);

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(daily).toMatchObject({
      active: true,
      nextRunAt: new Date("2026-03-01T09:00:00.000Z"),
      resumeOnRestore: false,
    });
    expect(lock).toHaveBeenCalledTimes(2);
    expect(enqueueIn).toHaveBeenCalledExactlyOnceWith(tx, expect.anything());
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith("space-1", "routines");
  });

  it("leaves another member's routine off, since it would run with their accounts", async () => {
    const mine = routine("mine");
    const theirs = routine("theirs", { userId: "user-2" });
    const { deps, enqueueIn } = fixture([mine, theirs]);

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(mine.active).toBe(true);
    expect(theirs).toMatchObject({ active: false, nextRunAt: null, resumeOnRestore: true });
    expect(enqueueIn).toHaveBeenCalledOnce();
  });

  it("leaves a routine that was already off before the archive off", async () => {
    const paused = routine("paused", { resumeOnRestore: false });
    const { deps, enqueueIn } = fixture([paused]);

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(paused).toMatchObject({ active: false, nextRunAt: null });
    expect(enqueueIn).not.toHaveBeenCalled();
  });

  it("checks a change trigger right away and turns an event-only routine on without a time", async () => {
    const watching = routine("watching", { crons: [], watch: { kind: "http" } });
    const webhook = routine("webhook", { crons: [] });
    const { deps, enqueueIn } = fixture([watching, webhook]);

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(watching).toMatchObject({ active: true, nextRunAt: new Date(Date.now() + 2_000) });
    expect(webhook).toMatchObject({ active: true, nextRunAt: null, resumeOnRestore: false });
    expect(enqueueIn).toHaveBeenCalledOnce();
  });

  it("schedules from the routine as it stands under the lock, not as first listed", async () => {
    const edited = routine("edited");
    const { deps, lock } = fixture([edited]);
    // A member's edit lands after the listing and before the row lock is taken.
    lock.mockImplementationOnce(async () => {
      edited.crons = ["30 10 * * *"];
      return [];
    });

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(edited.nextRunAt).toEqual(new Date("2026-03-01T10:30:00.000Z"));
  });

  it("does not turn on a routine a member turned off after the listing", async () => {
    const paused = routine("paused");
    const { deps, lock, enqueueIn } = fixture([paused]);
    // An explicit on or off clears the mark.
    lock.mockImplementationOnce(async () => {
      paused.resumeOnRestore = false;
      return [];
    });

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(paused.active).toBe(false);
    expect(enqueueIn).not.toHaveBeenCalled();
  });

  it("keeps a one-time routine off, since archiving dropped its time, and clears its mark", async () => {
    const once = routine("once", { crons: ["@once"] });
    const { deps, enqueueIn } = fixture([once]);

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(once).toMatchObject({ active: false, nextRunAt: null, resumeOnRestore: false });
    expect(enqueueIn).not.toHaveBeenCalled();
  });

  it("does nothing for a bot that is still archived", async () => {
    const daily = routine("daily");
    const { deps, enqueueIn } = fixture([daily], ["bot-1"]);

    await resumeRoutinesAfterRestore(deps, "user-1", ["bot-1"]);

    expect(daily).toMatchObject({ active: false, resumeOnRestore: true });
    expect(enqueueIn).not.toHaveBeenCalled();
  });
});
