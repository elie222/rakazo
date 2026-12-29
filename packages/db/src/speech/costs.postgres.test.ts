import { BillingKindLimitError } from "@rakazo/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { billingConfiguration } from "../billing/billing-configuration.js";
import {
  creditAccount,
  reconcileCreditPurchase,
  reserveCredits,
} from "../billing/model-credits.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import type { SpeechPrice } from "./costs.js";
import {
  admitLiveSpeech,
  admitSpeech,
  confirmSpeechCost,
  reconcileSpeechHold,
  recordLiveSpeechProgress,
  renewLiveSpeech,
  settleSpeech,
} from "./costs.js";

const suite = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
suite("operator speech costs (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let settings: { modelCreditsEnabled: boolean } | null;
  let organizationId: string;
  let actor: { userId: string; spaceId: string };
  const configuration = billingConfiguration()!;
  const price = {
    model: "speech-model",
    unit: "characters" as const,
    microsPerUnit: 2,
    maxRequestMicros: 100_000,
    source: "https://pricing.example/speech",
    version: "test-v1",
  };
  /** Two dollars a minute to the customer at the multiple of 2 below. */
  const livePrice = {
    ...price,
    unit: "seconds" as const,
    microsPerUnit: 2_000,
    maxRequestMicros: 10_000_000,
  };
  const admit = (p: SpeechPrice = price) =>
    runAsTenant(actor, () => admitSpeech(db.prisma, actor, "test-provider", "synthesize", p));
  const balance = async () => (await creditAccount(system, organizationId)).balanceMicros;
  const holds = (id: string) =>
    system.billingEntry.findMany({
      where: { id: { startsWith: `speech:${id}` } },
      orderBy: { createdAt: "asc" },
    });
  const configure = (limits: Record<string, number> = {}) =>
    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configuration,
        kinds: { ...configuration.kinds, speech: { multiple: 2 } },
        plans: { ...configuration.plans, trial: { ...configuration.plans.trial, limits } },
      }),
    );

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    system = asSystem(db.prisma);
    settings = await system.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { modelCreditsEnabled: true },
    });
    await system.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", modelCreditsEnabled: true },
      update: { modelCreditsEnabled: true },
    });
  });
  beforeEach(async () => {
    configure();
    organizationId = `speech-organization-${process.pid}-${crypto.randomUUID()}`;
    actor = { userId: "speech-test-account", spaceId: `${organizationId}-space` };
    await system.organization.create({
      data: {
        id: organizationId,
        name: organizationId,
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await system.space.create({ data: { id: actor.spaceId, organizationId, name: "General" } });
    await system.billingAccount.create({
      data: { organizationId, customerId: `cus_${organizationId}`, status: "trialing" },
    });
    await creditAccount(system, organizationId);
    // $1.50 of included credit, as the trial's starter grant is.
    const id = `grant:${organizationId}`;
    await runAsSystem("fund the fixture", () =>
      db.prisma.$transaction(async (tx) => {
        await tx.billingEntry.create({
          data: { id, source: id, organizationId, amountMicros: 1_500_000n },
        });
        await tx.modelCreditAccount.update({
          where: { organizationId },
          data: { balanceMicros: { increment: 1_500_000n } },
        });
        await tx.modelCreditLot.create({
          data: { id, organizationId, amountMicros: 1_500_000n, availableMicros: 1_500_000n },
        });
      }),
    );
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await system.speechCost.deleteMany({ where: { organizationId } });
    await system.space.deleteMany({ where: { organizationId } });
    await system.organization.delete({ where: { id: organizationId } });
  });
  afterAll(async () => {
    if (settings)
      await system.deploymentSettings.update({ where: { id: "default" }, data: settings });
    else await system.deploymentSettings.delete({ where: { id: "default" } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("holds the most a request can cost at the speech multiple and charges what it cost", async () => {
    const id = await admit();
    expect(await holds(id)).toMatchObject([
      { kind: "speech", amountMicros: -200_000n, pending: true, priceMultiple: 2 },
    ]);
    expect(await balance()).toBe(1_300_000n);
    const usage = { model: price.model, unit: price.unit, units: 10 };
    await runAsTenant(actor, () => settleSpeech(db.prisma, id, usage, "fake-request"));
    await runAsTenant(actor, () => settleSpeech(db.prisma, id, usage, "fake-request"));
    expect(await holds(id)).toMatchObject([
      { amountMicros: -40n, pending: false, reconciliationState: "complete" },
    ]);
    expect(await balance()).toBe(1_499_960n);
    expect(await system.speechCost.findUnique({ where: { id } })).toMatchObject({
      ...actor,
      state: "estimated",
      costMicros: 20n,
      units: 10,
      pricingVersion: "test-v1",
      providerRequestId: "fake-request",
    });
    // An operator's evidence replaces the estimate on the ledger too.
    const evidence = { costMicros: 15n, source: "invoice-export-v1", reference: "fake-line" };
    await runAsSystem("test billing evidence", () => confirmSpeechCost(db.prisma, id, evidence));
    await runAsSystem("test billing evidence", () => confirmSpeechCost(db.prisma, id, evidence));
    await expect(
      runAsSystem("test conflicting evidence", () =>
        confirmSpeechCost(db.prisma, id, { ...evidence, source: "different-source" }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await balance()).toBe(1_499_970n);
    await expect(
      runAsTenant(actor, () => confirmSpeechCost(db.prisma, id, evidence)),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("releases a hold the provider refused and charges an unknown cost in full", async () => {
    const refused = await admit();
    await runAsTenant(actor, () =>
      settleSpeech(db.prisma, refused, { model: price.model, unit: price.unit, units: 0 }),
    );
    const unknown = await admit({ ...price, unit: "tokens" as const });
    await runAsTenant(actor, () =>
      settleSpeech(
        db.prisma,
        unknown,
        { model: price.model, unit: "tokens", units: 40, inputTokens: 30, outputTokens: 10 },
        "fake-token-request",
      ),
    );
    expect(await holds(refused)).toMatchObject([{ amountMicros: 0n, pending: false }]);
    expect(await holds(unknown)).toMatchObject([{ amountMicros: -200_000n, pending: false }]);
    expect(await balance()).toBe(1_300_000n);
    expect(await system.speechCost.findUniqueOrThrow({ where: { id: unknown } })).toMatchObject({
      state: "unresolved",
      providerRequestId: "fake-token-request",
      billableUnits: { inputTokens: 30, outputTokens: 10 },
    });
  });

  it("admits only what the credits cover under concurrent requests", async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => admit()));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(7);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { kind: "TOO_MANY_REQUESTS" },
    });
    expect(await balance()).toBe(100_000n);
    expect(await system.speechCost.count({ where: { organizationId } })).toBe(7);
  });

  it("refuses what the plan's speech limit keeps from included credits", async () => {
    configure({ speech: 25 });
    await admit();
    await expect(admit()).rejects.toBeInstanceOf(BillingKindLimitError);
    expect(await system.speechCost.count({ where: { organizationId } })).toBe(1);
    // A live call starts with only what the limit leaves.
    await expect(
      runAsTenant(actor, () =>
        admitLiveSpeech(db.prisma, actor, "test-provider", livePrice, 600, 60),
      ),
    ).rejects.toMatchObject({ kind: "TOO_MANY_REQUESTS" });
  });

  it("only records speech where the deployment does not bill credits", async () => {
    await system.deploymentSettings.update({
      where: { id: "default" },
      data: { modelCreditsEnabled: false },
    });
    try {
      const id = await admit({ ...price, maxRequestMicros: 10_000_000 });
      expect(await holds(id)).toEqual([]);
      expect(await balance()).toBe(1_500_000n);
    } finally {
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { modelCreditsEnabled: true },
      });
    }
  });

  it.each([false, true])(
    "records zero-priced live speech without holding credits (billing configured: %s)",
    async (billing) => {
      if (!billing) vi.stubEnv("BILLING_CONFIGURATION", undefined);
      const free = { ...livePrice, microsPerUnit: 0 };
      const { id, seconds } = await runAsTenant(actor, () =>
        admitLiveSpeech(db.prisma, actor, "test-provider", free, 600, 60),
      );
      expect(seconds).toBe(600);
      expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
        state: "pending",
        reservedMicros: 0n,
        accountedMicros: 0n,
      });
      await runAsTenant(actor, () =>
        settleSpeech(db.prisma, id, { model: free.model, unit: "seconds", units: 42 }),
      );
      expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
        state: "estimated",
        units: 42,
        costMicros: 0n,
      });
      expect(await holds(id)).toEqual([]);
      expect(await balance()).toBe(1_500_000n);
    },
  );

  it("limits a live session to what is funded, renews it and settles the exact duration", async () => {
    const { id, seconds } = await runAsTenant(actor, () =>
      admitLiveSpeech(db.prisma, actor, "test-provider", livePrice, 600, 60),
    );
    // $1.50 at 4,000 micros a second.
    expect(seconds).toBe(374);
    expect(await renewLiveSpeech(db.prisma, id, 1, livePrice, 600)).toBe(0);
    await reconcileCreditPurchase(system, organizationId, {
      id: `${organizationId}-buy`,
      amountCents: 100,
    });
    expect(await renewLiveSpeech(db.prisma, id, 1, livePrice, 600)).toBe(250);
    await runAsTenant(actor, () =>
      settleSpeech(db.prisma, id, { model: livePrice.model, unit: "seconds", units: 400 }),
    );
    expect(await holds(id)).toMatchObject([
      { amountMicros: -1_496_000n, pending: false },
      { amountMicros: -104_000n, pending: false },
    ]);
    expect(await balance()).toBe(900_000n);
    expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: "estimated",
      costMicros: 800_000n,
      reservedMicros: 1_248_000n,
    });
    expect(await renewLiveSpeech(db.prisma, id, 2, livePrice, 600)).toBe(0);
  });

  it("reconciles an interrupted session at its last second and a request at its hold, once", async () => {
    const live = await runAsTenant(actor, () =>
      admitLiveSpeech(db.prisma, actor, "test-provider", livePrice, 60, 60),
    );
    await recordLiveSpeechProgress(db.prisma, live.id, 30);
    const request = await admit();
    const orphan = await reserveCredits(system, "speech", organizationId, 0.1, {
      callId: "speech:never-recorded",
    });
    const reconcile = (id: string, later: number) =>
      runAsSystem("test reconciliation", () =>
        reconcileSpeechHold(db.prisma, id, new Date(Date.now() + later)),
      );
    expect(await reconcile(live.id, 60_000)).toBeInstanceOf(Date);
    expect(await holds(live.id)).toMatchObject([{ pending: true }]);
    // Twice, as a retried reconciler pass would.
    for (let pass = 0; pass < 2; pass++) {
      expect(await reconcile(live.id, 11 * 60_000)).toBeNull();
      expect(await reconcile(request, 11 * 60_000)).toBeNull();
      expect(await reconcile("never-recorded", 0)).toBeNull();
    }
    expect(await holds(live.id)).toMatchObject([{ amountMicros: -120_000n, pending: false }]);
    expect(await holds(request)).toMatchObject([{ amountMicros: -200_000n, pending: false }]);
    expect(await system.billingEntry.findUniqueOrThrow({ where: { id: orphan } })).toMatchObject({
      amountMicros: 0n,
      pending: false,
    });
    expect(await balance()).toBe(1_180_000n);
  });

  it("settles speech the previous release admitted against its allowance only where it was admitted", async () => {
    // compat-shim(after v0.46.0): the previous release writes the row without a ledger hold.
    const id = crypto.randomUUID();
    await system.$executeRaw`
      INSERT INTO speech_costs (id, "userId", "spaceId", "organizationId", provider, operation,
        model, unit, "reservedMicros", "accountedMicros", "pricingSource", "pricingVersion",
        "microsPerUnit")
      VALUES (${id}, ${actor.userId}, ${actor.spaceId}, ${organizationId}, 'test-provider',
        'synthesize', ${price.model}, ${price.unit}, 100000, 100000, ${price.source},
        ${price.version}, ${price.microsPerUnit})`;
    await runAsTenant(actor, () =>
      settleSpeech(db.prisma, id, { model: price.model, unit: price.unit, units: 10 }),
    );
    expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: "estimated",
      accountedMicros: 20n,
    });
    expect(await holds(id)).toEqual([]);
    expect(await balance()).toBe(1_500_000n);
  });

  it("refuses direct tenant writes and other accounts' admission or settlement", async () => {
    const id = await admit();
    await runAsTenant(actor, async () => {
      expect(await db.prisma.$executeRaw`DELETE FROM speech_costs WHERE id = ${id}`).toBe(0);
      expect(
        await db.prisma.$executeRaw`UPDATE speech_costs SET "accountedMicros" = 0 WHERE id = ${id}`,
      ).toBe(0);
    });
    for (const other of [
      { ...actor, userId: "another-account" },
      { ...actor, spaceId: "another-space" },
    ]) {
      await expect(
        runAsTenant(other, () =>
          admitSpeech(db.prisma, actor, "test-provider", "synthesize", price),
        ),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      await expect(
        runAsTenant(other, () =>
          settleSpeech(db.prisma, id, { model: price.model, unit: price.unit, units: 1 }),
        ),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: "pending",
    });
    expect(await holds(id)).toMatchObject([{ pending: true }]);
  });

  it("classifies invalid reconciliation evidence and missing cost rows", async () => {
    const confirm = (costMicros: bigint) =>
      runAsSystem("test evidence", () =>
        confirmSpeechCost(db.prisma, "missing-speech-call", {
          costMicros,
          source: "fixture",
          reference: "fixture",
        }),
      );
    await expect(confirm(-1n)).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    await expect(confirm(0n)).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it.each([
    { rate: 0.07, units: 100, expected: 7n },
    { rate: 0.07, units: 101, expected: 8n },
    { rate: 0.7, units: 0.1, expected: 1n },
    { rate: 1e-7, units: 1e7, expected: 1n },
  ])("settles decimal pricing exactly ($rate × $units)", async ({ rate, units, expected }) => {
    const id = await admit({ ...price, microsPerUnit: rate });
    await runAsTenant(actor, () =>
      settleSpeech(db.prisma, id, { model: price.model, unit: price.unit, units }),
    );
    expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: "estimated",
      costMicros: expected,
      accountedMicros: expected,
    });
    expect(await holds(id)).toMatchObject([{ amountMicros: -2n * expected }]);
  });

  it("repairs NUL bytes and unpaired surrogates in raw speech cost writes", async () => {
    const id = await runAsTenant(actor, () =>
      admitSpeech(
        db.prisma,
        { ...actor, callId: "call\u0000\uD800id" },
        "test-provider",
        "synthesize",
        price,
      ),
    );
    await runAsTenant(actor, () =>
      settleSpeech(
        db.prisma,
        id,
        { model: price.model, unit: price.unit, units: 10 },
        "req\u0000id",
      ),
    );
    const evidence = {
      costMicros: 15n,
      source: "invoice\u0000source",
      reference: "line\u0000ref",
    };
    await runAsSystem("reconcile speech cost", () => confirmSpeechCost(db.prisma, id, evidence));
    // Re-confirming the same raw evidence stays idempotent after sanitization.
    await runAsSystem("reconcile speech cost", () => confirmSpeechCost(db.prisma, id, evidence));
    expect(await system.speechCost.findUnique({ where: { id } })).toMatchObject({
      callId: "call\uFFFD\uFFFDid",
      providerRequestId: "req\uFFFDid",
      state: "confirmed",
      confirmationSource: "invoice\uFFFDsource",
      confirmationReference: "line\uFFFDref",
    });
  });
});
