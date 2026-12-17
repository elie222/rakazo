import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { getOnboardingChecklist } from "./onboarding-checklist.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "ada@rakazo.test",
  isDeploymentOwner: false,
};

function makePrisma(options: {
  createdAt: Date;
  trialOnboarding?: string;
  billingStatus?: string;
  firstMessage?: boolean;
  connectedApp?: boolean;
  connectedCapability?: boolean;
  connectedMcpServer?: boolean;
  connectedMessagingIdentity?: boolean;
  connectedMessagingInstallation?: boolean;
  routine?: boolean;
  extraBot?: boolean;
  existingSources?: string[];
}) {
  const createdEntries: Array<{ source: string; amountMicros: bigint }> = [];
  const createdLots: Array<{ id: string; amountMicros: bigint }> = [];
  const existing = new Set(options.existingSources ?? []);

  const tx = {
    $queryRaw: vi.fn(async () => []),
    modelCreditEntry: {
      findUnique: vi.fn(async ({ where }: { where: { source: string } }) =>
        existing.has(where.source) ? { id: where.source } : null,
      ),
      create: vi.fn(async ({ data }: { data: { source: string; amountMicros: bigint } }) => {
        existing.add(data.source);
        createdEntries.push(data);
        return data;
      }),
    },
    organization: {
      findUnique: vi.fn(async () => ({
        billing: options.billingStatus
          ? { status: options.billingStatus, cancelAtPeriodEnd: false }
          : null,
      })),
    },
    modelCreditAccount: {
      findUniqueOrThrow: vi.fn(async () => ({ balanceMicros: 0n })),
      update: vi.fn(async () => ({})),
    },
    modelCreditLot: {
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async () => ({ _sum: { availableMicros: 0n } })),
      create: vi.fn(async ({ data }: { data: { id: string; amountMicros: bigint } }) => {
        createdLots.push(data);
        return data;
      }),
    },
  };

  const prisma = {
    user: {
      findUnique: vi.fn(async () => ({
        createdAt: options.createdAt,
        trialOnboarding: options.trialOnboarding,
      })),
    },
    space: {
      findUnique: vi.fn(async () => ({
        isDefault: true,
        createdByUserId: actor.userId,
        organizationId: "org-1",
        organization: {
          billing: options.billingStatus
            ? { status: options.billingStatus, cancelAtPeriodEnd: false }
            : null,
        },
      })),
    },
    message: { findFirst: vi.fn(async () => (options.firstMessage ? { id: "m1" } : null)) },
    connection: { findFirst: vi.fn(async () => (options.connectedApp ? { id: "c1" } : null)) },
    capabilityInstall: {
      findFirst: vi.fn(async () => (options.connectedCapability ? { id: "cap1" } : null)),
    },
    mcpServer: {
      findFirst: vi.fn(async () => (options.connectedMcpServer ? { id: "mcp1" } : null)),
    },
    messagingIdentity: {
      findFirst: vi.fn(async () => (options.connectedMessagingIdentity ? { id: "mi1" } : null)),
    },
    messagingInstallation: {
      findFirst: vi.fn(async () =>
        options.connectedMessagingInstallation ? { id: "inst1" } : null,
      ),
    },
    routine: { findFirst: vi.fn(async () => (options.routine ? { id: "r1" } : null)) },
    bot: { count: vi.fn(async () => (options.extraBot ? 2 : 1)) },
    modelCreditEntry: {
      findMany: vi.fn(async () => [...existing].map((source) => ({ source }))),
    },
    modelCreditAccount: { upsert: vi.fn(async () => ({})) },
    $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaClient;

  return { prisma, createdEntries, createdLots };
}

describe("getOnboardingChecklist", () => {
  it("skips checklist rewards for simple onboarding even after a first message", async () => {
    const now = new Date("2026-12-15T12:00:00Z");
    const { prisma, createdEntries } = makePrisma({
      createdAt: now,
      billingStatus: "trialing",
      trialOnboarding: "simple",
      firstMessage: true,
    });
    const result = await getOnboardingChecklist({ prisma, billingEnabled: true }, actor, now);
    expect(result.eligible).toBe(false);
    expect(createdEntries).toEqual([]);
  });

  it("returns ineligible for accounts created before the checklist launched", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const { prisma, createdEntries } = makePrisma({
      createdAt: new Date("2026-12-08T00:00:00Z"),
      billingStatus: "active",
      firstMessage: true,
    });
    const result = await getOnboardingChecklist({ prisma, billingEnabled: true }, actor, now);
    expect(result).toEqual({
      eligible: false,
      creditsEnabled: false,
      totalRewardCents: 0,
      earnedRewardCents: 0,
      steps: [],
    });
    expect(createdEntries).toEqual([]);
  });

  it("returns ineligible for accounts older than 30 days", async () => {
    const now = new Date("2027-02-01T12:00:00Z");
    const { prisma } = makePrisma({ createdAt: new Date("2026-12-10T00:00:00Z") });
    const result = await getOnboardingChecklist({ prisma, billingEnabled: true }, actor, now);
    expect(result).toEqual({
      eligible: false,
      creditsEnabled: false,
      totalRewardCents: 0,
      earnedRewardCents: 0,
      steps: [],
    });
  });

  it("grants one-time Cloud rewards for completed milestones totaling $8", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const capture = vi.fn();
    const { prisma, createdEntries } = makePrisma({
      createdAt: new Date("2026-12-10T00:00:00Z"),
      billingStatus: "active",
      firstMessage: true,
      connectedApp: true,
      routine: false,
      extraBot: false,
    });

    const result = await getOnboardingChecklist(
      {
        prisma,
        billingEnabled: true,
        analytics: { capture, setPersonProperties: vi.fn(), flush: vi.fn() },
      },
      actor,
      now,
    );

    expect(result).toEqual({
      eligible: true,
      creditsEnabled: true,
      totalRewardCents: 800,
      earnedRewardCents: 400,
      steps: [
        { id: "first_message", completed: true, rewardCents: 200 },
        { id: "connect_app", completed: true, rewardCents: 200 },
        { id: "create_routine", completed: false, rewardCents: 200 },
        { id: "second_bot", completed: false, rewardCents: 200 },
      ],
    });
    expect(createdEntries).toEqual([
      expect.objectContaining({
        source: "grant:onboarding:user-1:first_message",
        amountMicros: 2_000_000n,
      }),
      expect.objectContaining({
        source: "grant:onboarding:user-1:connect_app",
        amountMicros: 2_000_000n,
      }),
    ]);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("omits dollar rewards when billing is disabled", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const { prisma, createdEntries } = makePrisma({
      createdAt: new Date("2026-12-10T00:00:00Z"),
      firstMessage: true,
    });
    const result = await getOnboardingChecklist({ prisma, billingEnabled: false }, actor, now);
    expect(result.eligible).toBe(true);
    expect(result.creditsEnabled).toBe(false);
    expect(result.totalRewardCents).toBe(0);
    expect(result.earnedRewardCents).toBe(0);
    expect(createdEntries).toEqual([]);
  });

  it("counts MCP preset installs, MCP servers, and messaging links as a connected app", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const createdAt = new Date("2026-12-10T00:00:00Z");
    for (const flag of [
      { connectedCapability: true },
      { connectedMcpServer: true },
      { connectedMessagingIdentity: true },
      { connectedMessagingInstallation: true },
    ]) {
      const { prisma } = makePrisma({ createdAt, ...flag });
      const result = await getOnboardingChecklist({ prisma, billingEnabled: false }, actor, now);
      expect(result.steps.find((step) => step.id === "connect_app")?.completed).toBe(true);
    }
  });
});
