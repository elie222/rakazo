import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { ByokTier } from "@rakazo/contracts";
import { SANDBOX_HOURLY_COST_MICROS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { billingConfiguration, planComputerSize } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  sandboxAllowance,
  sandboxAllowanceUsedUp,
  sandboxHourlyCostMicros,
  sandboxHoursLeft,
} from "./sandbox-allowance.js";

const { plans, allowances } = billingConfiguration()!;
const micros = (cents: number) => cents * 10_000;
const STANDARD = micros(plans.standard.computerAllowanceCents);
/** A monthly credit plan's or granted credit's computer share, in micros. */
const creditShare = (cents: number) => micros((cents * allowances.creditPlanComputerPercent) / 100);
/** Hours Standard's allowance lasts at the default rate. */
const STANDARD_HOURS = STANDARD / SANDBOX_HOURLY_COST_MICROS;

function allowanceDeps(input: {
  billing: boolean;
  mode: string | null;
  creditAmountCents?: number | null;
  subscription?: {
    status: string;
    cancelAtPeriodEnd?: boolean;
    currentPeriodStartsAt?: Date | null;
    currentPeriodEndsAt?: Date | null;
    byokInterval?: "month" | "year";
    byokTier?: ByokTier | null;
    byokPriceCents?: number | null;
  };
  hours?: Array<{ kind: string; hours: number; size?: string | null; ownConnection?: boolean }>;
  sandbox?: Partial<SandboxProvider>;
  granted?: { creditCents: number; since: Date };
  extraCents?: number;
}) {
  const prisma = {
    deploymentSettings: {
      findUnique: vi.fn().mockResolvedValue({ modelCreditsEnabled: input.billing }),
    },
    organization: {
      findUnique: vi.fn().mockResolvedValue({
        modelCredits: input.mode ? { mode: input.mode } : null,
        billing:
          input.creditAmountCents === undefined && !input.subscription
            ? null
            : {
                creditAmountCents: input.creditAmountCents ?? null,
                status: input.subscription?.status ?? null,
                cancelAtPeriodEnd: input.subscription?.cancelAtPeriodEnd ?? false,
                currentPeriodStartsAt: input.subscription?.currentPeriodStartsAt ?? null,
                currentPeriodEndsAt: input.subscription?.currentPeriodEndsAt ?? null,
                byokInterval: input.subscription?.byokInterval ?? null,
                byokTier: input.subscription?.byokTier ?? null,
                byokPriceCents: input.subscription?.byokPriceCents ?? null,
              },
      }),
    },
    accessGrant: {
      aggregate: vi.fn().mockResolvedValue({
        _sum: { creditCents: input.granted?.creditCents ?? null },
        _min: { appliedAt: input.granted?.since ?? null },
      }),
    },
    computerAllowanceGrant: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: input.extraCents ?? null } }),
    },
    $queryRaw: vi.fn(async (_query: { values: unknown[] }) => input.hours ?? []),
  };
  return {
    prisma,
    deps: {
      prisma: prisma as unknown as PrismaClient,
      sandbox: { billsWhileRunning: () => true, ...input.sandbox } as SandboxProvider,
    },
  };
}

describe("computer allowance", () => {
  it("has no limit without model-credit billing", async () => {
    const { deps, prisma } = allowanceDeps({ billing: false, mode: "byok" });
    expect(await sandboxAllowance(deps, "organization")).toBeNull();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("gives an own-key organization Standard's allowance a period", async () => {
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      hours: [{ kind: "daytona", hours: 2.5 }],
    });
    expect(await sandboxAllowance(deps, "organization", new Date("2026-03-17T08:30:00Z"))).toEqual({
      limitMicros: STANDARD,
      usedMicros: 2.5 * SANDBOX_HOURLY_COST_MICROS,
      resetsAt: new Date("2026-04-01T00:00:00Z"),
    });
  });

  it("charges each confirmed size its own rate and keeps the rate for historical usage", async () => {
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      hours: [
        { kind: "boat", size: "standard", hours: 1 },
        { kind: "boat", size: "large", hours: 1 },
        { kind: "boat", size: "xlarge", hours: 1 },
        { kind: "boat", size: null, hours: 1 },
      ],
    });
    expect((await sandboxAllowance(deps, "organization"))?.usedMicros).toBe(550_000);
  });

  it("gives a live own-key subscription its tier's allowance", async () => {
    const limit = async (status: string, byokTier: ByokTier | null) =>
      (
        await sandboxAllowance(
          allowanceDeps({ billing: true, mode: "byok", subscription: { status, byokTier } }).deps,
          "organization",
        )
      )?.limitMicros;
    expect(await limit("active", "pro")).toBe(micros(plans.pro.computerAllowanceCents));
    expect(await limit("active", "ultra")).toBe(micros(plans.ultra.computerAllowanceCents));
    // An overdue plan's tier waits for its payment.
    expect(await limit("past_due", "max")).toBe(STANDARD);
    // Rows synced before tiers existed are Standard.
    expect(await limit("active", null)).toBe(STANDARD);
    // A lapsed plan's tier no longer applies.
    expect(await limit("canceled", "max")).toBe(STANDARD);
    // Every tier's trial gets the trial allowance.
    expect(await limit("trialing", "ultra")).toBe(micros(plans.trial.computerAllowanceCents));
  });

  it("adds extra allowance granted this period to a paid own-key tier", async () => {
    const periodStart = new Date("2026-03-10T00:00:00Z");
    const now = new Date("2026-03-17T00:00:00Z");
    const { deps, prisma } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: { status: "active", byokTier: "pro", currentPeriodStartsAt: periodStart },
      extraCents: 1_500,
    });
    expect((await sandboxAllowance(deps, "organization", now))?.limitMicros).toBe(
      micros(plans.pro.computerAllowanceCents + 1_500),
    );
    expect(prisma.computerAllowanceGrant.aggregate).toHaveBeenCalledWith({
      where: { organizationId: "organization", createdAt: { gte: periodStart } },
      _sum: { amountCents: true },
    });
  });

  it("gives a monthly credit plan its share of its amount", async () => {
    const { deps } = allowanceDeps({ billing: true, mode: "credits", creditAmountCents: 5000 });
    expect((await sandboxAllowance(deps, "organization"))?.limitMicros).toBe(creditShare(5000));
  });

  it.each<[string | null, string]>([
    ["credits", "a top-up switched its models to credits"],
    [null, "it never chose how to pay for models"],
  ])("keeps a paid own-key subscription's hours when its mode is %s (%s)", async (mode) => {
    const { deps } = allowanceDeps({
      billing: true,
      mode,
      subscription: { status: "active", byokTier: "pro", byokPriceCents: 4900 },
    });
    expect((await sandboxAllowance(deps, "organization"))?.limitMicros).toBe(
      micros(plans.pro.computerAllowanceCents),
    );
  });

  it("gives nothing without a monthly plan", async () => {
    const { deps } = allowanceDeps({ billing: true, mode: "credits", creditAmountCents: null });
    expect((await sandboxAllowance(deps, "organization"))?.limitMicros).toBe(0);
  });

  it.each([
    [null, null],
    ["active", 0],
    ["canceled", 5000],
    ["unpaid", 5000],
  ])(
    "does not promise a credit allowance reset with status %s and amount %s",
    async (status, amount) => {
      const { deps } = allowanceDeps({
        billing: true,
        mode: "credits",
        creditAmountCents: amount,
        subscription: status ? { status } : undefined,
      });
      expect(
        (await sandboxAllowance(deps, "organization", new Date("2026-03-17T08:30:00Z")))?.resetsAt,
      ).toBeNull();
    },
  );

  it("reports the reset for a live monthly credit plan", async () => {
    const resetsAt = new Date("2026-04-20T14:00:00Z");
    const { deps } = allowanceDeps({
      billing: true,
      mode: "credits",
      creditAmountCents: 5000,
      subscription: {
        status: "active",
        currentPeriodStartsAt: new Date("2026-03-20T14:00:00Z"),
        currentPeriodEndsAt: resetsAt,
      },
    });
    expect(
      (await sandboxAllowance(deps, "organization", new Date("2026-04-01T00:00:00Z")))?.resetsAt,
    ).toEqual(resetsAt);
  });

  it("gives granted credit without a monthly plan its share, once, since the first grant", async () => {
    const since = new Date("2026-01-15T00:00:00.000Z");
    const { deps, prisma } = allowanceDeps({
      billing: true,
      mode: "credits",
      granted: { creditCents: 5000, since },
    });
    expect((await sandboxAllowance(deps, "organization"))?.limitMicros).toBe(creditShare(5000));
    expect(prisma.$queryRaw.mock.calls[0]?.[0].values).toContainEqual(since);
  });

  it("does not add granted credit to a monthly credit plan", async () => {
    const { deps, prisma } = allowanceDeps({
      billing: true,
      mode: "credits",
      creditAmountCents: 2000,
      granted: { creditCents: 5000, since: new Date() },
    });
    expect((await sandboxAllowance(deps, "organization"))?.limitMicros).toBe(creditShare(2000));
    expect(prisma.accessGrant.aggregate).not.toHaveBeenCalled();
  });

  it("gives a trial its allowance and a cancelled trial nothing", async () => {
    const trial = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: { status: "trialing" },
    });
    expect((await sandboxAllowance(trial.deps, "organization"))?.limitMicros).toBe(
      micros(plans.trial.computerAllowanceCents),
    );
    const cancelled = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: { status: "trialing", cancelAtPeriodEnd: true },
    });
    expect((await sandboxAllowance(cancelled.deps, "organization"))?.limitMicros).toBe(0);
  });

  it("keeps the full allowance for a paid plan set to cancel", async () => {
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: { status: "active", cancelAtPeriodEnd: true },
    });
    expect((await sandboxAllowance(deps, "organization"))?.limitMicros).toBe(STANDARD);
  });

  it("counts from the start of the billing period, up to now", async () => {
    const periodStart = new Date("2026-02-20T14:00:00.000Z");
    const { deps, prisma } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: { status: "active", currentPeriodStartsAt: periodStart },
    });
    const now = new Date("2026-03-17T08:30:00.000Z");
    await sandboxAllowance(deps, "organization", now);
    const values = prisma.$queryRaw.mock.calls[0]?.[0].values;
    expect(values).toContainEqual(periodStart);
    expect(values).toContainEqual(now);
  });

  it("renews a yearly plan's allowance monthly, on the day the year began", async () => {
    const periodStart = new Date("2026-01-31T14:00:00.000Z");
    const since = async (now: string) => {
      const { deps, prisma } = allowanceDeps({
        billing: true,
        mode: "byok",
        subscription: {
          status: "active",
          currentPeriodStartsAt: periodStart,
          byokInterval: "year",
        },
      });
      await sandboxAllowance(deps, "organization", new Date(now));
      // The query reads `now`, `now`, then `since`.
      return prisma.$queryRaw.mock.calls[0]?.[0].values[2];
    };
    expect(await since("2026-01-31T15:00:00.000Z")).toEqual(periodStart);
    // February is short, so its anniversary is the 28th.
    expect(await since("2026-03-10T00:00:00.000Z")).toEqual(new Date("2026-02-28T14:00:00.000Z"));
    expect(await since("2026-03-31T13:00:00.000Z")).toEqual(new Date("2026-02-28T14:00:00.000Z"));
    expect(await since("2026-03-31T14:00:00.000Z")).toEqual(new Date("2026-03-31T14:00:00.000Z"));
    expect(await since("2026-12-05T00:00:00.000Z")).toEqual(new Date("2026-11-30T14:00:00.000Z"));
  });

  it.each([
    ["2026-01-31T15:00:00Z", "2026-02-28T14:00:00Z"],
    ["2026-03-10T00:00:00Z", "2026-03-31T14:00:00Z"],
    ["2026-03-31T14:00:00Z", "2026-04-30T14:00:00Z"],
    ["2026-12-05T00:00:00Z", "2026-12-31T14:00:00Z"],
  ])("reports the yearly plan's monthly reset at %s", async (now, expected) => {
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: {
        status: "active",
        currentPeriodStartsAt: new Date("2026-01-31T14:00:00Z"),
        currentPeriodEndsAt: new Date("2027-01-31T14:00:00Z"),
        byokInterval: "year",
      },
    });
    expect((await sandboxAllowance(deps, "organization", new Date(now)))?.resetsAt).toEqual(
      new Date(expected),
    );
  });

  it("uses the monthly subscription's period end for its reset", async () => {
    const resetsAt = new Date("2026-04-20T14:00:00Z");
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: {
        status: "active",
        currentPeriodStartsAt: new Date("2026-03-20T14:00:00Z"),
        currentPeriodEndsAt: resetsAt,
      },
    });
    expect(
      (await sandboxAllowance(deps, "organization", new Date("2026-04-01T00:00:00Z")))?.resetsAt,
    ).toEqual(resetsAt);
  });

  it("omits the reset when a monthly subscription's end is unavailable", async () => {
    const periodStart = new Date("2026-03-20T14:00:00Z");
    const { deps, prisma } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: {
        status: "active",
        byokInterval: "month",
        currentPeriodStartsAt: periodStart,
        currentPeriodEndsAt: null,
      },
    });
    const allowance = await sandboxAllowance(
      deps,
      "organization",
      new Date("2026-04-01T00:00:00Z"),
    );
    expect(prisma.$queryRaw.mock.calls[0]?.[0].values[2]).toEqual(periodStart);
    expect(allowance?.resetsAt).toBeNull();
  });

  it.each([null, new Date("2026-05-20T14:00:00Z")])(
    "keeps an annual plan's reset aligned with calendar-month usage when its start is %s",
    async (currentPeriodStartsAt) => {
      const { deps, prisma } = allowanceDeps({
        billing: true,
        mode: "byok",
        subscription: {
          status: "active",
          currentPeriodStartsAt,
          currentPeriodEndsAt: new Date("2027-01-20T14:00:00Z"),
          byokInterval: "year",
        },
      });
      const allowance = await sandboxAllowance(
        deps,
        "organization",
        new Date("2026-04-10T00:00:00Z"),
      );
      expect(prisma.$queryRaw.mock.calls[0]?.[0].values[2]).toEqual(
        new Date("2026-04-01T00:00:00Z"),
      );
      expect(allowance?.resetsAt).toEqual(new Date("2026-05-01T00:00:00Z"));
    },
  );

  it("does not promise a reset at the end of a trial or cancelled plan", async () => {
    for (const status of ["trialing", "active"]) {
      const { deps } = allowanceDeps({
        billing: true,
        mode: "byok",
        subscription: {
          status,
          cancelAtPeriodEnd: true,
          currentPeriodStartsAt: new Date("2026-03-20T14:00:00Z"),
          currentPeriodEndsAt: new Date("2026-04-20T14:00:00Z"),
        },
      });
      expect(
        (await sandboxAllowance(deps, "organization", new Date("2026-04-01T00:00:00Z")))?.resetsAt,
      ).toBeNull();
    }
  });

  it("does not promise monthly resets on a yearly plan scheduled to cancel", async () => {
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: {
        status: "active",
        byokInterval: "year",
        byokTier: "max",
        cancelAtPeriodEnd: true,
        currentPeriodStartsAt: new Date("2026-01-20T14:00:00Z"),
        currentPeriodEndsAt: new Date("2027-01-20T14:00:00Z"),
      },
    });
    const allowance = await sandboxAllowance(
      deps,
      "organization",
      new Date("2026-04-01T00:00:00Z"),
    );
    expect(allowance?.resetsAt).toBeNull();
    expect(allowance?.limitMicros).toBe(micros(plans.max.computerAllowanceCents));
  });

  it("counts the calendar month without a live subscription", async () => {
    const { deps, prisma } = allowanceDeps({
      billing: true,
      mode: "byok",
      subscription: {
        status: "canceled",
        currentPeriodStartsAt: new Date("2026-02-20T14:00:00.000Z"),
      },
    });
    const now = new Date("2026-03-17T08:30:00.000Z");
    await sandboxAllowance(deps, "organization", now);
    const values = prisma.$queryRaw.mock.calls[0]?.[0].values;
    expect(values).toContainEqual(new Date("2026-03-01T00:00:00.000Z"));
  });

  it("counts only computers that bill while running", async () => {
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      hours: [
        { kind: "boat", hours: 2 },
        { kind: "docker", hours: 10 },
      ],
      sandbox: {
        billsWhileRunning: (computer) => computer.kind === "boat",
      },
    });
    expect((await sandboxAllowance(deps, "organization"))?.usedMicros).toBe(400_000);
  });

  it("counts time on the owner's own provider account as free", async () => {
    const { deps } = allowanceDeps({
      billing: true,
      mode: "byok",
      hours: [
        { kind: "boat", hours: 2 },
        { kind: "boat", hours: 10, ownConnection: true },
      ],
      sandbox: { billsWhileRunning: () => true },
    });
    expect((await sandboxAllowance(deps, "organization"))?.usedMicros).toBe(400_000);
  });
});

describe("computer allowance used up", () => {
  function usedUpDeps(hours: number, organizationId: string | null = "organization") {
    const { deps, prisma } = allowanceDeps({
      billing: true,
      mode: "byok",
      hours: [{ kind: "e2b", hours }],
    });
    Object.assign(prisma, {
      space: {
        findUnique: vi.fn().mockResolvedValue(organizationId ? { organizationId } : null),
      },
    });
    return deps;
  }
  const paid = { spaceId: "space", kind: "e2b" };

  it("stops a billed computer only once the period's allowance is spent", async () => {
    expect(await sandboxAllowanceUsedUp(usedUpDeps(STANDARD_HOURS - 0.5), paid)).toBe(false);
    expect(await sandboxAllowanceUsedUp(usedUpDeps(STANDARD_HOURS), paid)).toBe(true);
  });

  it("never stops a free computer or one whose space is gone", async () => {
    expect(
      await sandboxAllowanceUsedUp(usedUpDeps(STANDARD_HOURS), {
        spaceId: "space",
        kind: "desktop",
      }),
    ).toBe(false);
    expect(await sandboxAllowanceUsedUp(usedUpDeps(STANDARD_HOURS, null), paid)).toBe(false);
  });

  it("never stops a computer on its owner's own provider account", async () => {
    expect(
      await sandboxAllowanceUsedUp(usedUpDeps(STANDARD_HOURS), { ...paid, ownConnection: true }),
    ).toBe(false);
  });
});

describe("computer hourly cost", () => {
  it("uses the default only for providers that bill while running", () => {
    expect(
      sandboxHourlyCostMicros({ billsWhileRunning: () => true } as never, { kind: "e2b" }),
    ).toBe(SANDBOX_HOURLY_COST_MICROS);
    expect(sandboxHourlyCostMicros({} as SandboxProvider, { kind: "docker" })).toBe(0);
  });

  it("never charges for a host computer", () => {
    const sandbox = { billsWhileRunning: () => true } as never;
    expect(sandboxHourlyCostMicros(sandbox, { kind: "desktop" })).toBe(0);
  });
});

describe("computer hours left", () => {
  it("shows whole hours, rounded down", () => {
    expect(sandboxHoursLeft({ limitMicros: 5_000_000, usedMicros: 2_250_000 })).toBe(13);
    expect(sandboxHoursLeft({ limitMicros: 5_000_000, usedMicros: 0 })).toBe(25);
  });

  it("shows tenths when less than an hour is left", () => {
    expect(sandboxHoursLeft({ limitMicros: 5_000_000, usedMicros: 4_900_000 })).toBe(0.5);
    expect(sandboxHoursLeft({ limitMicros: 5_000_000, usedMicros: 4_999_999 })).toBe(1 / 200_000);
    expect(sandboxHoursLeft({ limitMicros: 5_000_000, usedMicros: 5_000_000 })).toBe(0);
  });

  it("never goes below zero once spent", () => {
    expect(sandboxHoursLeft({ limitMicros: 5_000_000, usedMicros: 6_000_000 })).toBe(0);
  });
});

describe("plan computer size", () => {
  function sizeFor(
    mode: string | null,
    billing: { status: string | null; byokTier: string | null; byokPriceCents?: number } | null,
    computerSize = "standard",
    chosen: { space?: string; owner?: string } = {},
  ) {
    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue({ computerSize: chosen.owner ?? null }) },
      computer: {
        findUnique: vi.fn().mockResolvedValue({
          size: computerSize,
          userId: "owner",
          space: {
            computerSize: chosen.space ?? null,
            organization: {
              modelCredits: mode ? { mode } : null,
              billing: billing && { byokPriceCents: null, ...billing },
            },
          },
        }),
      },
    };
    return planComputerSize(prisma as unknown as PrismaClient, "computer");
  }

  it("defaults to Standard, and honors the computer's choice within the plan's size limit", async () => {
    expect(await sizeFor("byok", { status: "active", byokTier: "pro" })).toBe("standard");
    expect(await sizeFor("byok", { status: "active", byokTier: "max" })).toBe("standard");
    expect(await sizeFor("byok", { status: "active", byokTier: "pro" }, "large")).toBe("large");
    expect(await sizeFor("byok", { status: "trialing", byokTier: "max" }, "xlarge")).toBe("xlarge");
    expect(await sizeFor("byok", { status: "active", byokTier: "standard" })).toBe("standard");
    expect(
      await sizeFor(
        "credits",
        { status: "active", byokTier: "max", byokPriceCents: 9900 },
        "xlarge",
      ),
    ).toBe("xlarge");
  });

  it("runs a size above the plan at the largest size it allows", async () => {
    expect(await sizeFor("byok", { status: "active", byokTier: "pro" }, "xlarge")).toBe("large");
    expect(await sizeFor("byok", { status: "canceled", byokTier: "max" }, "xlarge")).toBe(
      "standard",
    );
  });

  it("uses the Space's size, else its owner's, unless the computer kept a size of its own", async () => {
    const max = { status: "active", byokTier: "max" };
    expect(await sizeFor("byok", max, "standard", { owner: "large" })).toBe("large");
    expect(await sizeFor("byok", max, "standard", { space: "xlarge", owner: "large" })).toBe(
      "xlarge",
    );
    expect(await sizeFor("byok", max, "large", { space: "xlarge", owner: "xlarge" })).toBe("large");
  });

  it("keeps credits, lapsed plans and plans without a tier standard", async () => {
    expect(await sizeFor("credits", { status: "active", byokTier: null })).toBe("standard");
    expect(await sizeFor("byok", { status: "canceled", byokTier: "max" })).toBe("standard");
    expect(await sizeFor("byok", { status: "trialing", byokTier: null })).toBe("standard");
    expect(await sizeFor("byok", null)).toBe("standard");
    expect(await sizeFor(null, null)).toBe("standard");
  });
});
