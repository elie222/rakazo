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
  signupSurface?: string | null;
  billingStatus?: string;
  firstMessage?: boolean;
  firstUserRun?: boolean;
  connectedApp?: boolean;
  connectedCapability?: boolean;
  connectedMcpServer?: boolean;
  connectedMessagingIdentity?: boolean;
  connectedMessagingInstallation?: boolean;
  routine?: boolean;
  extraBot?: boolean;
  desktopDevice?: boolean;
  mobilePush?: boolean;
  existingSources?: string[];
}) {
  const createdEntries: Array<{ source: string; amountMicros: bigint }> = [];
  const createdLots: Array<{ id: string; amountMicros: bigint }> = [];
  const existing = new Set(options.existingSources ?? []);

  const tx = {
    $queryRaw: vi.fn(async () => []),
    billingEntry: {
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
        signupSurface: options.signupSurface ?? null,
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
    run: { findFirst: vi.fn(async () => (options.firstUserRun ? { id: "run-1" } : null)) },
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
    userDevice: {
      findFirst: vi.fn(async ({ where }: { where: { kind: string } }) =>
        where.kind === "computer" && options.desktopDevice ? { id: "dev-1" } : null,
      ),
    },
    desktopPushDevice: { findFirst: vi.fn(async () => null) },
    pushRegistration: {
      findFirst: vi.fn(async () => (options.mobilePush ? { id: "push-1" } : null)),
    },
    billingEntry: {
      findMany: vi.fn(async () => [...existing].map((source) => ({ source }))),
    },
    modelCreditAccount: { upsert: vi.fn(async () => ({})) },
    $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaClient;

  return { prisma, createdEntries, createdLots };
}

describe("getOnboardingChecklist", () => {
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

  it("grants one-time Cloud rewards for completed milestones totaling $10", async () => {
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
      totalRewardCents: 1000,
      earnedRewardCents: 400,
      steps: [
        { id: "first_message", completed: true, rewardCents: 200 },
        { id: "connect_app", completed: true, rewardCents: 200 },
        { id: "create_routine", completed: false, rewardCents: 200 },
        { id: "second_bot", completed: false, rewardCents: 200 },
        { id: "get_app", completed: false, rewardCents: 200 },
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

  it("counts answering an opener ask card as writing a first message", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const { prisma } = makePrisma({
      createdAt: new Date("2026-12-10T00:00:00Z"),
      firstUserRun: true,
    });
    const result = await getOnboardingChecklist({ prisma, billingEnabled: false }, actor, now);
    expect(result.steps.find((step) => step.id === "first_message")?.completed).toBe(true);
  });

  it("rewards get_app for the native app the user is missing", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const createdAt = new Date("2026-12-10T00:00:00Z");

    // Web signup completes with desktop (or mobile).
    const webWithDesktop = await getOnboardingChecklist(
      {
        prisma: makePrisma({ createdAt, signupSurface: "web", desktopDevice: true }).prisma,
        billingEnabled: false,
      },
      actor,
      now,
    );
    expect(webWithDesktop.steps.find((step) => step.id === "get_app")?.completed).toBe(true);

    // Desktop signup needs mobile.
    const desktopOnly = await getOnboardingChecklist(
      {
        prisma: makePrisma({ createdAt, signupSurface: "desktop", desktopDevice: true }).prisma,
        billingEnabled: false,
      },
      actor,
      now,
    );
    expect(desktopOnly.steps.find((step) => step.id === "get_app")?.completed).toBe(false);

    const desktopWithMobile = await getOnboardingChecklist(
      {
        prisma: makePrisma({
          createdAt,
          signupSurface: "desktop",
          desktopDevice: true,
          mobilePush: true,
        }).prisma,
        billingEnabled: false,
      },
      actor,
      now,
    );
    expect(desktopWithMobile.steps.find((step) => step.id === "get_app")?.completed).toBe(true);

    // Mobile signup needs desktop.
    const mobileOnly = await getOnboardingChecklist(
      {
        prisma: makePrisma({ createdAt, signupSurface: "ios", mobilePush: true }).prisma,
        billingEnabled: false,
      },
      actor,
      now,
    );
    expect(mobileOnly.steps.find((step) => step.id === "get_app")?.completed).toBe(false);
  });
});
