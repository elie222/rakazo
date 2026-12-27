import type { MediaGenerationProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { allowanceTerms } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  avatarDesignerRefusal,
  hostedMediaPrice,
  hostedMediaWithinAllowance,
  imageGenerationAvailable,
  mediaBalance,
  priceMediaGeneration,
} from "./media-usage.js";

// A paid plan's monthly media allowance, in micros.
const BALANCE = allowanceTerms()!.mediaCents * 10_000;
const provider = { prices: { imageMicros: 40_000, videoMicros: 0 } } as MediaGenerationProvider;

function prisma(input: {
  billing: boolean;
  status?: string;
  chargedMicros?: number;
  pendingMicros?: number;
  pendingCharged?: boolean;
}) {
  return {
    userModelCredential: { findMany: vi.fn().mockResolvedValue([]) },
    externalEffect: {
      findMany: vi.fn().mockResolvedValue(
        input.pendingMicros
          ? [
              {
                id: "job",
                request: { charge: { organizationId: "org", micros: input.pendingMicros } },
              },
            ]
          : [],
      ),
    },
    space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org" }) },
    deploymentSettings: {
      findUnique: vi.fn().mockResolvedValue({ modelCreditsEnabled: input.billing }),
    },
    organization: {
      findUnique: vi.fn().mockResolvedValue({
        billing: input.status
          ? { status: input.status, byokTier: "standard", byokPriceCents: 1500 }
          : null,
      }),
    },
    mediaCharge: {
      findMany: vi.fn().mockResolvedValue(input.pendingCharged ? [{ source: "media:job" }] : []),
      aggregate: vi.fn().mockResolvedValue({ _sum: { amountMicros: input.chargedMicros ?? 0 } }),
    },
  } as unknown as PrismaClient;
}

describe("hosted media pricing", () => {
  it("meters nothing where billing is off", async () => {
    expect(
      await priceMediaGeneration(prisma({ billing: false }), provider, "space", "image"),
    ).toEqual({ charge: null });
  });

  it("charges a paid plan the provider's price while its media balance covers it", async () => {
    expect(
      await priceMediaGeneration(
        prisma({ billing: true, status: "active" }),
        provider,
        "space",
        "image",
      ),
    ).toEqual({ charge: { organizationId: "org", micros: 40_000 } });
  });

  it("prices an edit above a plain image, so pictures sent in cannot overrun the balance", async () => {
    const nearlySpent = prisma({
      billing: true,
      status: "active",
      chargedMicros: BALANCE - 40_000,
    });
    expect(await priceMediaGeneration(nearlySpent, provider, "space", "image")).toEqual({
      charge: { organizationId: "org", micros: 40_000 },
    });
    expect(
      await priceMediaGeneration(nearlySpent, provider, "space", "image", undefined, 3),
    ).toHaveProperty("error");
  });

  it("refuses once the media balance cannot cover the price", async () => {
    const spent = prisma({ billing: true, status: "active", chargedMicros: BALANCE - 20_000 });
    expect(await priceMediaGeneration(spent, provider, "space", "image")).toHaveProperty("error");
  });

  it("lets a generation through once its own hold is what uses up the balance", async () => {
    const full = prisma({ billing: true, status: "active", chargedMicros: BALANCE });
    const heldBy = { id: "job", createdAt: new Date() };
    expect(await priceMediaGeneration(full, provider, "space", "image", heldBy)).toEqual({
      charge: { organizationId: "org", micros: 40_000 },
    });
  });

  it("counts videos still running against the balance", async () => {
    const busy = prisma({ billing: true, status: "active", pendingMicros: BALANCE - 20_000 });
    expect(await priceMediaGeneration(busy, provider, "space", "image")).toHaveProperty("error");
    const mediaGeneration = {
      ...provider,
      capabilities: { images: true, video: false, offline: false },
    };
    expect(
      await imageGenerationAvailable(
        { prisma: busy, mediaGeneration, secretStore: { load: vi.fn() } },
        { userId: "member", spaceId: "space" },
      ),
    ).toBe(true);
  });

  it("counts a running video once its charge is written", async () => {
    const charged = prisma({
      billing: true,
      status: "active",
      pendingMicros: BALANCE - 20_000,
      pendingCharged: true,
    });
    expect(await priceMediaGeneration(charged, provider, "space", "image")).toHaveProperty(
      "charge",
    );
  });

  it.each(["before", "after"])("counts a job settling %s the hold lookup once", async (timing) => {
    let settled = false;
    const db = prisma({ billing: true, status: "active", pendingMicros: BALANCE - 20_000 });
    const balance = await mediaBalance(
      {
        ...db,
        mediaCharge: {
          findMany: async () => {
            settled = true;
            return timing === "before" ? [{ source: "media:job" }] : [];
          },
          aggregate: async ({ where }: { where: { source?: { notIn: string[] } } }) => ({
            _sum: {
              amountMicros:
                settled && !where.source?.notIn.includes("media:job") ? BALANCE - 20_000 : 0,
            },
          }),
        },
      } as unknown as PrismaClient,
      "org",
    );
    expect(balance?.usedMicros).toBe(BALANCE - 20_000);
  });

  it("refuses during a trial", async () => {
    const trial = prisma({ billing: true, status: "trialing" });
    expect(await priceMediaGeneration(trial, provider, "space", "image")).toHaveProperty("error");
  });

  it("refuses without a paid plan", async () => {
    const none = prisma({ billing: true });
    expect(await priceMediaGeneration(none, provider, "space", "image")).toHaveProperty("error");
  });

  it.each([
    ["active", 0, true],
    ["trialing", 0, false],
    ["active", 100_000_000, false],
    [undefined, 0, false],
  ] as const)(
    "checks hosted image availability for %s with %s micros used",
    async (status, chargedMicros, expected) => {
      const mediaGeneration = {
        ...provider,
        capabilities: { images: true, video: false, offline: false },
      };
      expect(
        (await avatarDesignerRefusal(
          {
            prisma: prisma({ billing: true, status, chargedMicros }),
            mediaGeneration,
            secretStore: { load: vi.fn() },
          },
          { userId: "member", spaceId: "space" },
        )) === undefined,
      ).toBe(expected);
    },
  );

  it("never refuses what the provider gives away", async () => {
    const trial = prisma({ billing: true, status: "trialing" });
    expect(await priceMediaGeneration(trial, provider, "space", "video")).toEqual({
      charge: null,
    });
  });

  it("never prices media made with the owner's own connection", () => {
    const own = {
      record: { kind: "connection", connectionId: "c", model: "m" } as const,
      provider,
    };
    expect(hostedMediaPrice(prisma({ billing: true }), own, "space")).toBeUndefined();
  });
  it("stops offering hosted media one generation of which costs more than the monthly balance", async () => {
    const dear = {
      capabilities: { images: true, video: true, offline: false },
      prices: { imageMicros: 40_000, videoMicros: 1_600_000 },
      generateImage: vi.fn(),
    } as unknown as MediaGenerationProvider;
    const metered = await hostedMediaWithinAllowance(prisma({ billing: true }), dear);
    expect(metered?.capabilities).toEqual({ images: true, video: false, offline: false });
    expect(metered?.generateImage).toBe(dear.generateImage);
    expect(await hostedMediaWithinAllowance(prisma({ billing: false }), dear)).toBe(dear);
  });
});
