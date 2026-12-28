import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { billingConfiguration, planComputerSize, planComputerStart } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { sandboxHourlyPriceMicros, sandboxHoursLeft } from "./sandbox-billing.js";

const hourly = (size: string) => {
  const price = billingConfiguration()!.kinds.computer;
  return "unitPricesUsd" in price ? price.unitPricesUsd[`${size}-hour`]! * 1_000_000 : 0;
};

describe("computer hourly price", () => {
  const billed = { billsWhileRunning: () => true } as unknown as SandboxProvider;

  it("prices each size from the deployment, an unconfirmed size as the largest", () => {
    expect(sandboxHourlyPriceMicros(billed, { kind: "boat", size: "large" })).toBe(hourly("large"));
    expect(sandboxHourlyPriceMicros(billed, { kind: "e2b" })).toBe(hourly("xlarge"));
    expect(sandboxHourlyPriceMicros(billed, { kind: "boat", size: "small" })).toBe(
      hourly("standard") / 2,
    );
  });

  it("never charges a host computer, the owner's own account, or a provider that does not bill", () => {
    expect(sandboxHourlyPriceMicros(billed, { kind: "desktop" })).toBe(0);
    expect(sandboxHourlyPriceMicros(billed, { kind: "e2b", ownConnection: true })).toBe(0);
    expect(sandboxHourlyPriceMicros({} as SandboxProvider, { kind: "docker" })).toBe(0);
  });
});

describe("computer hours left", () => {
  it("shows whole hours rounded down, tenths under an hour, and never below zero", () => {
    expect(sandboxHoursLeft(2_750_000, 200_000)).toBe(13);
    expect(sandboxHoursLeft(100_000, 200_000)).toBe(0.5);
    expect(sandboxHoursLeft(1, 200_000)).toBe(1 / 200_000);
    expect(sandboxHoursLeft(-1_000_000, 200_000)).toBe(0);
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

  it("plans the memory and CPUs chosen for a computer on the Mac, its bot's before its owner's", async () => {
    const start = async (
      owner: Record<string, unknown> | null,
      computer: { scope: string; bots: Record<string, unknown>[] } = { scope: "team", bots: [] },
    ) =>
      (
        await planComputerStart(
          {
            user: { findUnique: vi.fn().mockResolvedValue(owner) },
            computer: {
              findUnique: vi.fn().mockResolvedValue({
                size: "standard",
                userId: "owner",
                space: {
                  computerSize: "large",
                  organization: { modelCredits: null, billing: null },
                },
                ...computer,
              }),
            },
          } as unknown as PrismaClient,
          "computer",
        )
      ).localSize;
    expect(await start({ localComputerMemoryGb: 8, localComputerCpus: 4 })).toEqual({
      memoryGb: 8,
      cpus: 4,
    });
    expect(await start(null)).toEqual({ memoryGb: null, cpus: null });

    const owner = { localComputerMemoryGb: 8, localComputerCpus: 4 };
    const bots = [{ localComputerMemoryGb: 2, localComputerCpus: null }];
    expect(await start(owner, { scope: "dedicated", bots })).toEqual({ memoryGb: 2, cpus: 4 });
    expect(await start(owner, { scope: "team", bots })).toEqual({ memoryGb: 8, cpus: 4 });
  });
});
