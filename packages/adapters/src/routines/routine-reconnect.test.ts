import { beforeEach, describe, expect, it, vi } from "vitest";
import { holdRoutineForApp } from "./routine-reconnect.js";

const notifyRun = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock("../runs/lifecycle/run-notifications.js", () => ({
  notifyRun: (...args: unknown[]) => notifyRun(...args),
}));

function fixture(routine: Record<string, unknown> = {}) {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    routine: {
      findUnique: vi.fn(async () => ({
        active: true,
        userId: "owner",
        name: "Inbox digest",
        nextRunAt: new Date(),
        crons: ["0 8 * * *"],
        reconnectApp: null,
        bot: { name: "Ada" },
        ...routine,
      })),
      update: vi.fn(async () => ({ updatedAt: new Date("2027-01-06T10:00:00.000Z") })),
    },
    connection: { findFirst: vi.fn(async () => ({ id: "connection" })) },
  };
  const notifyOwner = vi.fn(async (..._args: unknown[]) => undefined);
  const deps = {
    prisma: { $transaction: vi.fn(async (fn: (client: unknown) => unknown) => fn(tx)) },
    messagingDelivery: { notifyOwner },
  } as unknown as Parameters<typeof holdRoutineForApp>[0];
  const run = {
    routineId: "routine",
    userId: "owner",
    spaceId: "space",
    botId: "bot",
    threadId: "chat",
  };
  const app = { connectorId: "fake", slug: "gmail", name: "Gmail" };
  return { tx, deps, run, app, notifyOwner };
}

beforeEach(() => notifyRun.mockClear());

describe("holding a routine for an app", () => {
  it("tells the owner once, by push and in their linked chat app", async () => {
    const f = fixture();
    await holdRoutineForApp(f.deps, f.run, f.app);
    expect(notifyRun).toHaveBeenCalledExactlyOnceWith(
      f.deps,
      expect.objectContaining({ userId: "owner", threadId: "chat", routineId: "routine" }),
      {
        kind: "help",
        title: "Ada needs you to reconnect Gmail",
        body: "The Inbox digest routine is on hold until you sign in again.",
        botId: "bot",
        threadId: "chat",
      },
    );
    const [note] = f.notifyOwner.mock.calls[0] as [
      { botId: string; userId: string; idempotencyKey: string; text: (url?: string) => string },
    ];
    expect(note).toMatchObject({ botId: "bot", userId: "owner" });
    expect(note.idempotencyKey).toBe("routine-hold:routine:2027-01-06T10:00:00.000Z");
    expect(note.text("https://app.test/app/bot")).toBe(
      "Gmail needs you to sign in again, so the Inbox digest routine is on hold. Reconnect Gmail in the app: https://app.test/app/bot",
    );
    expect(note.text(undefined)).toBe(
      "Gmail needs you to sign in again, so the Inbox digest routine is on hold. Reconnect Gmail in the app.",
    );
  });

  it("changes nothing and tells no one when it is already on hold", async () => {
    const f = fixture({ reconnectApp: { connectorId: "fake", provider: "gmail" } });
    await holdRoutineForApp(f.deps, f.run, f.app);
    expect(f.tx.routine.update).not.toHaveBeenCalled();
    expect(notifyRun).not.toHaveBeenCalled();
    expect(f.notifyOwner).not.toHaveBeenCalled();
  });

  it.each([
    ["another member's run", { userId: "member" }, {}],
    ["an inactive routine", {}, { active: false }],
    ["an event-only routine", {}, { nextRunAt: null }],
    ["a one-time routine", {}, { crons: ["@once"] }],
  ])("never holds for %s", async (_case, run, routine) => {
    const f = fixture(routine);
    await holdRoutineForApp(f.deps, { ...f.run, ...run }, f.app);
    expect(f.tx.routine.update).not.toHaveBeenCalled();
    expect(notifyRun).not.toHaveBeenCalled();
  });

  it("never holds for an organization's shared sign-in", async () => {
    const f = fixture();
    await holdRoutineForApp(f.deps, f.run, { ...f.app, organizationConnectionId: "shared-1" });
    expect(f.tx.routine.update).not.toHaveBeenCalled();
    expect(notifyRun).not.toHaveBeenCalled();
  });

  it("never holds when the owner has no saved sign-in for the app", async () => {
    const f = fixture();
    f.tx.connection.findFirst.mockResolvedValueOnce(null as never);
    await holdRoutineForApp(f.deps, f.run, f.app);
    expect(f.tx.routine.update).not.toHaveBeenCalled();
  });
});
