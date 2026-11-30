import type { Actor } from "@rakazo/contracts";
import { SHARED_CONTROL_ACTIVE_MS } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import {
  reportComputerActivity,
  takeComputerControl,
  takeRequestedComputerControl,
} from "./computer-control.js";

type Row = Record<string, unknown> & { id: string };

/** Enough of Prisma's where clauses for the control writes under test. */
function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Record<string, unknown>[]).some((c) => matches(row, c));
    const value = row[key];
    if (condition !== null && typeof condition === "object" && !(condition instanceof Date)) {
      const c = condition as Record<string, unknown>;
      if ("not" in c) return value !== c.not;
      if ("gt" in c) return value instanceof Date && value.getTime() > (c.gt as Date).getTime();
      if ("lte" in c) return value instanceof Date && value.getTime() <= (c.lte as Date).getTime();
      return true;
    }
    if (condition instanceof Date)
      return value instanceof Date && value.getTime() === condition.getTime();
    return (value ?? null) === condition;
  });
}

function apply(row: Row, data: Record<string, unknown>) {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && "increment" in (value as object)) {
      row[key] = Number(row[key] ?? 0) + Number((value as { increment: number }).increment);
    } else row[key] = value;
  }
}

const rows = new Map<string, Row>();
let members = 1;
const prisma = {
  spaceMember: { count: vi.fn(async () => members) },
  computer: {
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const row of rows.values()) {
          if (matches(row, where)) {
            apply(row, data);
            count += 1;
          }
        }
        return { count };
      },
    ),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
      const row = rows.get(where.id);
      return row ? { ...row } : null;
    }),
    findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
      ...rows.get(where.id)!,
    })),
  },
};

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  createRepos: () => ({
    getBot: async (_actor: Actor, botId: string) => ({
      id: botId,
      name: "Bot",
      thread: { id: "thread-1" },
      computer: { ...rows.get("computer-1")! },
    }),
  }),
}));

const events = { append: vi.fn(async () => undefined) };
const jobs = { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) };
const deps = { prisma, events, jobs, sandbox: {} } as unknown as RouterDeps;
const actor = { userId: "user-1", spaceId: "space-1" } as Actor;

function computer() {
  return rows.get("computer-1")!;
}

beforeEach(() => {
  rows.clear();
  rows.set("computer-1", {
    id: "computer-1",
    spaceId: "space-1",
    userId: "user-1",
    providerRef: "ref",
    state: "running",
    maintenanceId: null,
    controlHolder: "none",
    controlLeaseId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
    controlUserId: null,
    controlFence: 7,
    controlMode: "exclusive",
    controlActiveUntil: null,
  });
  events.append.mockClear();
  members = 1;
});

describe("shared control (side panel lab)", () => {
  it("grants a shared lease without moving the fence, so the bot keeps working", async () => {
    const granted = await takeComputerControl(deps, actor, "bot-1", "shared");
    expect(granted.mode).toBe("shared");
    expect(computer()).toMatchObject({
      controlHolder: "user",
      controlLeaseId: granted.leaseId,
      controlMode: "shared",
      controlActiveUntil: null,
      controlFence: 7,
    });
  });

  it("classic Take control still moves the fence and holds exclusively", async () => {
    const granted = await takeComputerControl(deps, actor, "bot-1");
    expect(granted.mode).toBe("exclusive");
    expect(computer()).toMatchObject({ controlMode: "exclusive", controlFence: 8 });
  });

  it("upgrades a shared lease to exclusive in place when the bot asks for help", async () => {
    const shared = await takeComputerControl(deps, actor, "bot-1", "shared");
    const exclusive = await takeComputerControl(deps, actor, "bot-1");
    expect(exclusive).toMatchObject({ leaseId: shared.leaseId, mode: "exclusive" });
    expect(computer()).toMatchObject({ controlMode: "exclusive", controlFence: 8 });
  });

  it("never downgrades exclusive control: hard always wins", async () => {
    const exclusive = await takeComputerControl(deps, actor, "bot-1");
    const again = await takeComputerControl(deps, actor, "bot-1", "shared");
    expect(again).toMatchObject({ leaseId: exclusive.leaseId, mode: "exclusive" });
    expect(computer().controlMode).toBe("exclusive");
    // Input reports leave exclusive control alone: the bot already waits for it.
    await reportComputerActivity(deps, actor, "bot-1");
    expect(computer()).toMatchObject({ controlActiveUntil: null, controlFence: 8 });
  });

  it("two viewers of the same person share one lease, and input from either renews it", async () => {
    const first = await takeComputerControl(deps, actor, "bot-1", "shared");
    const second = await takeComputerControl(deps, actor, "bot-1", "shared");
    expect(second.leaseId).toBe(first.leaseId);
    const now = new Date();
    await reportComputerActivity(deps, actor, "bot-1", now);
    await reportComputerActivity(deps, actor, "bot-1", new Date(now.getTime() + 1_000));
    expect((computer().controlActiveUntil as Date).getTime()).toBe(
      now.getTime() + 1_000 + SHARED_CONTROL_ACTIVE_MS,
    );
  });

  it("moves the fence on the first input after a quiet spell only", async () => {
    await takeComputerControl(deps, actor, "bot-1", "shared");
    const now = new Date();
    await reportComputerActivity(deps, actor, "bot-1", now);
    expect(computer().controlFence).toBe(8);
    await reportComputerActivity(deps, actor, "bot-1", new Date(now.getTime() + 1_000));
    expect(computer().controlFence).toBe(8);
    // After the window lapsed, the next input is a new spell: the bot must look again.
    await reportComputerActivity(
      deps,
      actor,
      "bot-1",
      new Date(now.getTime() + 1_000 + SHARED_CONTROL_ACTIVE_MS + 1),
    );
    expect(computer().controlFence).toBe(9);
  });

  it("a shared request never ends this person's takeover of another bot's screen", async () => {
    // A Team computer: the person holds bot A's screen exclusively (Take control or teaching), and
    // a second tab with a stale status opens the side panel for bot B on the same computer.
    const held = await takeComputerControl(deps, actor, "bot-a");
    const before = { ...computer() };
    await expect(takeComputerControl(deps, actor, "bot-b", "shared")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(
      takeRequestedComputerControl(deps, actor, "bot-b", "shared", async () => true),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(computer()).toEqual(before);
    expect(computer()).toMatchObject({
      controlLeaseId: held.leaseId,
      controlBotId: "bot-a",
      controlMode: "exclusive",
    });
  });

  it("a shared request never ends this person's shared lease on another bot's screen either", async () => {
    const held = await takeComputerControl(deps, actor, "bot-a", "shared");
    await expect(takeComputerControl(deps, actor, "bot-b", "shared")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(computer()).toMatchObject({ controlLeaseId: held.leaseId, controlBotId: "bot-a" });
  });

  it("a shared request may replace a lease that already lapsed", async () => {
    await takeComputerControl(deps, actor, "bot-a");
    computer().controlLeaseExpiresAt = new Date(Date.now() - 1_000);
    computer().controlHolder = "none";
    computer().controlLeaseId = null;
    const granted = await takeComputerControl(deps, actor, "bot-b", "shared");
    expect(computer()).toMatchObject({ controlLeaseId: granted.leaseId, controlBotId: "bot-b" });
  });

  it("refuses input reports from someone who does not hold the screen", async () => {
    await expect(reportComputerActivity(deps, actor, "bot-1")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await takeComputerControl(deps, actor, "bot-1", "shared");
    const other = { userId: "user-2", spaceId: "space-1" } as Actor;
    await expect(reportComputerActivity(deps, other, "bot-1")).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  describe("the takeover request, as the route makes it", () => {
    const labOn = async () => true;
    const labOff = async () => false;

    it("lab off: Take control is exclusive exactly as before, and no shared lease is ever made", async () => {
      const granted = await takeRequestedComputerControl(deps, actor, "bot-1", undefined, labOff);
      expect(granted.mode).toBe("exclusive");
      expect(computer()).toMatchObject({ controlMode: "exclusive", controlFence: 8 });
      rows.get("computer-1")!.controlHolder = "none";
      rows.get("computer-1")!.controlLeaseId = null;
      await expect(
        takeRequestedComputerControl(deps, actor, "bot-1", "shared", labOff),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // Refused outright: never quietly turned into exclusive control.
      expect(computer()).toMatchObject({ controlHolder: "none", controlLeaseId: null });
    });

    it("lab on: grants shared control in a Space of one", async () => {
      const granted = await takeRequestedComputerControl(deps, actor, "bot-1", "shared", labOn);
      expect(granted.mode).toBe("shared");
    });

    it("lab on, shared Space: the panel stays watch-only so other members can still take it", async () => {
      members = 2;
      await expect(
        takeRequestedComputerControl(deps, actor, "bot-1", "shared", labOn),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(computer()).toMatchObject({ controlHolder: "none", controlLeaseId: null });
      // Take control itself is unchanged there.
      const granted = await takeRequestedComputerControl(deps, actor, "bot-1", undefined, labOn);
      expect(granted.mode).toBe("exclusive");
    });
  });
});
