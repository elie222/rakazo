import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { admitSpeech, confirmSpeechCost, remainingSpeechAllowance, settleSpeech } from "./costs.js";

const suite = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
suite("operator speech costs (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let settings: { modelCreditsEnabled: boolean } | null;
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `speech-organization-${suffix}`;
  const actor = { userId: "speech-test-account", spaceId: `speech-space-${suffix}` };
  // A $15 plan includes 20%: $3, or three of these reservations.
  const limit = 3_000_000n;
  const price = {
    model: "speech-model",
    unit: "characters" as const,
    microsPerUnit: 2,
    maxRequestMicros: 1_000_000,
    source: "https://pricing.example/speech",
    version: "test-v1",
  };
  const admit = () =>
    runAsTenant(actor, () => admitSpeech(db.prisma, actor, "test-provider", "synthesize", price));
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
    await system.organization.create({
      data: {
        id: organizationId,
        name: organizationId,
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await system.space.create({
      data: { id: actor.spaceId, organizationId, name: "General" },
    });
    await system.billingAccount.create({
      data: {
        organizationId,
        customerId: `speech-customer-${suffix}`,
        status: "active",
        byokTier: "standard",
        byokPriceCents: 1_500,
        byokInterval: "month",
        currentPeriodStartsAt: new Date(Date.now() - 86_400_000),
        currentPeriodEndsAt: new Date(Date.now() + 29 * 86_400_000),
      },
    });
  });
  beforeEach(async () => {
    await system.speechCost.deleteMany({ where: { spaceId: actor.spaceId } });
  });
  afterAll(async () => {
    await system.speechCost.deleteMany({ where: { spaceId: actor.spaceId } });
    await system.billingAccount.deleteMany({ where: { organizationId } });
    await system.space.deleteMany({ where: { id: actor.spaceId } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    if (settings)
      await system.deploymentSettings.update({ where: { id: "default" }, data: settings });
    else await system.deploymentSettings.delete({ where: { id: "default" } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });
  async function used() {
    const remaining = await remainingSpeechAllowance(system, actor.spaceId);
    return limit - remaining!;
  }
  it("refuses direct tenant writes to cost evidence", async () => {
    const id = await admit();
    await runAsTenant(actor, async () => {
      expect(await db.prisma.$executeRaw`DELETE FROM speech_costs WHERE id = ${id}`).toBe(0);
      expect(
        await db.prisma.$executeRaw`UPDATE speech_costs SET "accountedMicros" = 0 WHERE id = ${id}`,
      ).toBe(0);
    });
    expect(await used()).toBe(1_000_000n);
    expect(await system.speechCost.count({ where: { spaceId: actor.spaceId } })).toBe(1);
  });
  it("admits only the available allowance under concurrent database requests", async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, admit));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(await used()).toBe(limit);
    expect(await system.speechCost.count({ where: { spaceId: actor.spaceId } })).toBe(3);
  });
  it("uses live token costs above the reservation once and falls back to seconds without evidence", async () => {
    const rate = { ...price, unit: "seconds" as const };
    const live = {
      model: rate.model,
      inputAudioTokens: 40000,
      inputTextTokens: 0,
      inputImageTokens: 0,
      cachedTokens: 0,
      outputAudioTokens: 0,
      outputTextTokens: 0,
      estimatedMicros: 1280000,
      transcriptionMicros: 0,
    };
    await runAsTenant(actor, async () => {
      const id = await admitSpeech(db.prisma, actor, "test-provider", "live", rate);
      const duration = { model: rate.model, unit: rate.unit, units: 10 };
      await settleSpeech(db.prisma, id, { ...duration, live });
      await settleSpeech(db.prisma, id, duration);
      const second = await admitSpeech(db.prisma, actor, "test-provider", "live", rate);
      await settleSpeech(db.prisma, second, duration);
    });
    expect(await used()).toBe(1280020n);
    expect(
      await system.speechCost.findFirst({
        where: { spaceId: actor.spaceId, costMicros: 1280000n },
      }),
    ).toMatchObject({ operation: "live", billableUnits: { live } });
  });
  it("settles once, records attribution and provenance, and confirms actual cost separately", async () => {
    const id = await admit();
    const usage = {
      model: price.model,
      unit: price.unit,
      units: 10,
    };
    await runAsTenant(actor, () => settleSpeech(db.prisma, id, usage, "fake-request"));
    await runAsTenant(actor, () => settleSpeech(db.prisma, id, usage, "fake-request"));
    expect(await used()).toBe(20n);
    expect(await system.speechCost.findUnique({ where: { id } })).toMatchObject({
      ...actor,
      state: "estimated",
      costMicros: 20n,
      units: 10,
      pricingVersion: "test-v1",
      providerRequestId: "fake-request",
    });
    const evidence = {
      costMicros: 15n,
      source: "invoice-export-v1",
      reference: "fake-invoice-line",
    };
    await runAsSystem("test billing evidence", () => confirmSpeechCost(db.prisma, id, evidence));
    await runAsSystem("test billing evidence", () => confirmSpeechCost(db.prisma, id, evidence));
    await expect(
      runAsSystem("test conflicting evidence", () =>
        confirmSpeechCost(db.prisma, id, { ...evidence, source: "different-source" }),
      ),
    ).rejects.toMatchObject({
      kind: "CONFLICT",
      message: "Speech cost already confirmed with different evidence",
    });
    expect(await used()).toBe(15n);
    expect((await system.speechCost.findUniqueOrThrow({ where: { id } })).state).toBe("confirmed");
    await expect(
      runAsTenant(actor, () => confirmSpeechCost(db.prisma, id, evidence)),
    ).rejects.toMatchObject({
      kind: "FORBIDDEN",
      message: "Speech reconciliation requires system context",
    });
  });
  it("classifies cross-account and cross-Space speech access as forbidden", async () => {
    const id = await admit();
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
    expect(await used()).toBe(1_000_000n);
    expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: "pending",
      accountedMicros: 1_000_000n,
    });
  });
  it("classifies invalid reconciliation evidence and missing cost rows", async () => {
    await expect(
      runAsSystem("test invalid evidence", () =>
        confirmSpeechCost(db.prisma, "missing-speech-call", {
          costMicros: -1n,
          source: "fixture",
          reference: "fixture",
        }),
      ),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    await expect(
      runAsSystem("test missing speech record", () =>
        confirmSpeechCost(db.prisma, "missing-speech-call", {
          costMicros: 0n,
          source: "fixture",
          reference: "fixture",
        }),
      ),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });
  it.each([
    { rate: 0.07, units: 100, expected: 7n },
    { rate: 0.07, units: 101, expected: 8n },
    { rate: 0.7, units: 0.1, expected: 1n },
    { rate: 1e-7, units: 1e7, expected: 1n },
  ])("settles decimal pricing exactly ($rate × $units)", async ({ rate, units, expected }) => {
    const id = await runAsTenant(actor, () =>
      admitSpeech(db.prisma, actor, "test-provider", "synthesize", {
        ...price,
        microsPerUnit: rate,
      }),
    );
    await runAsTenant(actor, () =>
      settleSpeech(db.prisma, id, { model: price.model, unit: price.unit, units }),
    );
    expect(await used()).toBe(expected);
    expect(await system.speechCost.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: "estimated",
      costMicros: expected,
      accountedMicros: expected,
    });
  });

  it("retains uncertain reservations and recovers only with evidence, including a zero charge", async () => {
    const pending = await admit();
    const unresolved = await admit();
    await runAsTenant(actor, () => settleSpeech(db.prisma, unresolved, undefined));
    expect(await used()).toBe(2_000_000n);
    expect((await system.speechCost.findUniqueOrThrow({ where: { id: pending } })).state).toBe(
      "pending",
    );
    await runAsSystem("test no-charge evidence", () =>
      confirmSpeechCost(db.prisma, pending, {
        costMicros: 0n,
        source: "provider-export",
        reference: "fake-no-charge",
      }),
    );
    expect(await used()).toBe(1_000_000n);
  });
  it("keeps mismatched and mixed token usage unresolved with evidence intact", async () => {
    const mismatched = await admit();
    await runAsTenant(actor, () =>
      settleSpeech(db.prisma, mismatched, { model: "different-model", unit: "seconds", units: 2 }),
    );
    const tokenPrice = { ...price, unit: "tokens" as const };
    const tokenId = await runAsTenant(actor, () =>
      admitSpeech(db.prisma, actor, "test-provider", "transcribe", tokenPrice),
    );
    await runAsTenant(actor, () =>
      settleSpeech(
        db.prisma,
        tokenId,
        { model: price.model, unit: "tokens", units: 40, inputTokens: 30, outputTokens: 10 },
        "fake-token-request",
      ),
    );
    expect(await used()).toBe(2_000_000n);
    const row = await system.speechCost.findUniqueOrThrow({ where: { id: tokenId } });
    expect(row).toMatchObject({
      state: "unresolved",
      providerRequestId: "fake-token-request",
      billableUnits: { inputTokens: 30, outputTokens: 10 },
    });
  });
  it("restores the shared allowance after a refused live session while retaining unknown usage", async () => {
    const otherSpaceId = `${actor.spaceId}-backup`;
    await system.space.create({ data: { id: otherSpaceId, organizationId, name: "Other" } });
    try {
      await admit();
      const id = await runAsTenant(actor, () =>
        admitSpeech(db.prisma, actor, "test-provider", "transcribe", { ...price, unit: "seconds" }),
      );
      expect(await remainingSpeechAllowance(system, otherSpaceId)).toBe(limit - 2_000_000n);
      await runAsTenant(actor, () =>
        settleSpeech(db.prisma, id, { model: price.model, unit: "seconds", units: 0 }),
      );
      for (const space of [actor.spaceId, otherSpaceId])
        expect(await remainingSpeechAllowance(system, space)).toBe(limit - 1_000_000n);
    } finally {
      await system.space.deleteMany({ where: { id: otherSpaceId } });
    }
  });
  it("keeps counting a deleted Space's speech against its organization", async () => {
    await admit();
    const otherSpaceId = `${actor.spaceId}-other`;
    await system.space.create({ data: { id: otherSpaceId, organizationId, name: "Other" } });
    try {
      await system.space.delete({ where: { id: actor.spaceId } });
      expect(await remainingSpeechAllowance(system, otherSpaceId)).toBe(limit - 1_000_000n);
    } finally {
      await system.space.deleteMany({ where: { id: otherSpaceId } });
      await system.space.create({ data: { id: actor.spaceId, organizationId, name: "General" } });
    }
  });
  it("counts observed overruns, renews with the plan's period and refuses without a plan", async () => {
    const id = await admit();
    await runAsTenant(actor, () =>
      settleSpeech(db.prisma, id, { model: price.model, unit: price.unit, units: 2_000_000 }),
    );
    expect(await used()).toBe(4_000_000n);
    await expect(admit()).rejects.toThrow("allowance unavailable");
    await system.billingAccount.update({
      where: { organizationId },
      data: { currentPeriodStartsAt: new Date(Date.now() + 1_000) },
    });
    expect(
      await remainingSpeechAllowance(system, actor.spaceId, new Date(Date.now() + 2_000)),
    ).toBe(limit);
    await system.billingAccount.update({
      where: { organizationId },
      data: {
        currentPeriodStartsAt: new Date(Date.now() - 31 * 86_400_000),
        currentPeriodEndsAt: new Date(Date.now() - 86_400_000),
      },
    });
    try {
      await system.speechCost.deleteMany({ where: { spaceId: actor.spaceId } });
      // A subscription still marked active after its period ended pays for nothing more.
      await expect(admit()).rejects.toThrow("allowance unavailable");
      await system.billingAccount.update({
        where: { organizationId },
        data: {
          status: "canceled",
          currentPeriodStartsAt: new Date(Date.now() - 86_400_000),
          currentPeriodEndsAt: new Date(Date.now() + 29 * 86_400_000),
        },
      });
      await expect(admit()).rejects.toThrow("allowance unavailable");
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { modelCreditsEnabled: false },
      });
      expect(await remainingSpeechAllowance(system, actor.spaceId)).toBeNull();
      await admit();
    } finally {
      await system.billingAccount.update({ where: { organizationId }, data: { status: "active" } });
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { modelCreditsEnabled: true },
      });
    }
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
