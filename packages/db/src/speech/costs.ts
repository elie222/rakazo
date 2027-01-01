import { randomUUID } from "node:crypto";
import type { VoiceUsage } from "@rakazo/adapter-kit";
import {
  ClientError,
  MODEL_CREDIT_CAP_REACHED_ERROR,
  MODEL_CREDITS_EXHAUSTED_ERROR,
  sanitizeJsonValue,
} from "@rakazo/core";
import { billingConfiguration, customerPriceUsd } from "../billing/billing-configuration.js";
import {
  fundableCreditMicros,
  MICROS_PER_DOLLAR,
  reserveCredits,
  settleCreditsTx,
} from "../billing/model-credits.js";
import { pendingTimedHoldsWhere } from "../billing/timed-holds.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import type { DbContext } from "../database/row-security.js";
import { currentDbContext, runAsSystem } from "../database/row-security.js";
import { storedText } from "../database/text-sanitization.js";
import { CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";

export interface SpeechPrice {
  model: string;
  unit: "characters" | "seconds" | "tokens";
  microsPerUnit: number;
  maxRequestMicros: number;
  source: string;
  version: string;
}

type SpeechScope = { userId: string; spaceId: string; callId?: string };

/** The ledger call a speech request holds its price under; a live session's renewals add `:n`. */
const speechCallId = (id: string, segment = 0) =>
  segment ? `speech:${id}:${segment}` : `speech:${id}`;

/** A pending request not heard from for this long was interrupted. */
const SPEECH_STALE_MS = 10 * 60_000;

/** Refused when the organization's credits cannot pay for the request. */
const SPEECH_CREDITS_REFUSAL = "Not enough credits for voice. Add credits in Billing.";

function requireOwner(scope: { userId: string; spaceId: string }, action: string) {
  const context = currentDbContext();
  if (!context) throw new Error(`Speech ${action} requires the owning account context`);
  if (
    context.kind === "tenant" &&
    (context.userId !== scope.userId || context.spaceId !== scope.spaceId)
  )
    throw new ClientError("FORBIDDEN", `Speech ${action} requires the owning account context`);
}

/**
 * The Space's organization, and whether its speech is charged to its credits: where the
 * deployment bills credits under a billing configuration. Elsewhere speech is only recorded.
 */
async function speechBilling(prisma: PrismaClient, spaceId: string) {
  const [space, settings] = await Promise.all([
    prisma.space.findUnique({ where: { id: spaceId }, select: { organizationId: true } }),
    billingConfiguration()
      ? prisma.deploymentSettings.findUnique({
          where: { id: "default" },
          select: { modelCreditsEnabled: true },
        })
      : null,
  ]);
  if (!space) throw new ClientError("NOT_FOUND", "Space not found");
  return { organizationId: space.organizationId, metered: Boolean(settings?.modelCreditsEnabled) };
}

/** Holds `providerMicros` times the speech multiple on the ledger; a refusal is the caller's. */
async function holdSpeech(
  prisma: PrismaClient,
  organizationId: string,
  scope: SpeechScope,
  callId: string,
  provider: string,
  model: string,
  providerMicros: number,
) {
  if (providerMicros <= 0) return;
  const multiple = customerPriceUsd("speech", 1);
  try {
    await reserveCredits(
      prisma,
      "speech",
      organizationId,
      (providerMicros * multiple) / MICROS_PER_DOLLAR,
      {
        callId,
        userId: scope.userId,
        spaceId: scope.spaceId,
        provider,
        model,
        priceMultiple: multiple,
      },
    );
  } catch (error) {
    if (error instanceof Error && error.message === MODEL_CREDITS_EXHAUSTED_ERROR)
      throw new ClientError("TOO_MANY_REQUESTS", SPEECH_CREDITS_REFUSAL);
    if (error instanceof Error && error.message === MODEL_CREDIT_CAP_REACHED_ERROR)
      throw new ClientError("TOO_MANY_REQUESTS", MODEL_CREDIT_CAP_REACHED_ERROR);
    throw error;
  }
}

async function recordSpeechCost(
  prisma: PrismaClient,
  id: string,
  scope: SpeechScope,
  organizationId: string,
  provider: string,
  operation: "synthesize" | "transcribe" | "live",
  price: SpeechPrice,
  heldMicros: number,
) {
  await prisma.$executeRaw`
    INSERT INTO speech_costs
      (id, "userId", "spaceId", "organizationId", "callId", provider, operation, model, unit,
       "reservedMicros", "accountedMicros", "pricingSource", "pricingVersion", "microsPerUnit")
    VALUES (${id}, ${scope.userId}, ${scope.spaceId}, ${organizationId},
      ${scope.callId === undefined ? null : storedText(scope.callId)}, ${storedText(provider)},
      ${operation}, ${storedText(price.model)}, ${price.unit}, ${BigInt(heldMicros)},
      ${BigInt(heldMicros)}, ${storedText(price.source)}, ${storedText(price.version)},
      ${price.microsPerUnit})`;
}

/**
 * Provider micros of speech the Space's organization can fund now for this member, or null where
 * speech is only recorded.
 */
export async function fundableSpeechMicros(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
): Promise<number | null> {
  return runAsSystem("speech funding from an organization's credits", async () => {
    const billing = await speechBilling(prisma, scope.spaceId);
    if (!billing.metered) return null;
    const fundable = await fundableCreditMicros(
      prisma,
      "speech",
      billing.organizationId,
      scope.userId,
    );
    return Number(fundable) / customerPriceUsd("speech", 1);
  });
}

/**
 * Holds the most a request can cost before the provider is asked. If it fails or is interrupted,
 * the hold survives: only evidence of no charge may release it.
 */
export async function admitSpeech(
  prisma: PrismaClient,
  scope: SpeechScope,
  provider: string,
  operation: "synthesize" | "transcribe",
  price: SpeechPrice,
) {
  requireOwner(scope, "admission");
  const id = randomUUID();
  await runAsSystem("Admit operator-funded speech for the authenticated account", async () => {
    const billing = await speechBilling(prisma, scope.spaceId);
    if (billing.metered)
      await holdSpeech(
        prisma,
        billing.organizationId,
        scope,
        speechCallId(id),
        provider,
        price.model,
        price.maxRequestMicros,
      );
    // A hold without its row is returned by the reconciler.
    await recordSpeechCost(
      prisma,
      id,
      scope,
      billing.organizationId,
      provider,
      operation,
      price,
      price.maxRequestMicros,
    );
  });
  return id;
}

/** How many seconds one live hold covers: the price's largest hold, the longest, and the funds. */
/** The most one live hold covers at `price`; a shorter hold is all the credits allow. */
export function largestLiveHoldSeconds(price: SpeechPrice, longestSeconds: number): number {
  const rate = price.microsPerUnit;
  return rate > 0
    ? Math.min(longestSeconds, Math.floor(price.maxRequestMicros / rate))
    : longestSeconds;
}

async function liveHoldSeconds(
  prisma: PrismaClient,
  billing: { organizationId: string; metered: boolean },
  userId: string,
  price: SpeechPrice,
  longestSeconds: number,
) {
  const rate = price.microsPerUnit;
  const largest = largestLiveHoldSeconds(price, longestSeconds);
  if (!billing.metered || rate <= 0) return { largest, seconds: largest };
  const fundable = await fundableCreditMicros(prisma, "speech", billing.organizationId, userId);
  // A micro less, so rounding the reservation up never asks for more than there is.
  const funded = Math.floor(Number(fundable - 1n) / customerPriceUsd("speech", rate));
  return { largest, seconds: Math.max(0, Math.min(largest, funded)) };
}

/**
 * Admits a live session for as long as can be funded now, up to `longestSeconds` and the price's
 * largest hold. Refused when that is under `minSeconds`; returns the seconds the hold covers.
 */
export async function admitLiveSpeech(
  prisma: PrismaClient,
  scope: SpeechScope,
  provider: string,
  price: SpeechPrice,
  longestSeconds: number,
  minSeconds: number,
): Promise<{ id: string; seconds: number }> {
  requireOwner(scope, "admission");
  const id = randomUUID();
  const seconds = await runAsSystem("Admit a live speech session", async () => {
    const billing = await speechBilling(prisma, scope.spaceId);
    const hold = await liveHoldSeconds(prisma, billing, scope.userId, price, longestSeconds);
    if (hold.largest < 1)
      throw new ClientError(
        "BAD_REQUEST",
        "Deployment voice reservation is too small for a live call.",
      );
    if (hold.seconds < Math.min(minSeconds, hold.largest))
      throw new ClientError("TOO_MANY_REQUESTS", SPEECH_CREDITS_REFUSAL);
    const heldMicros = Math.ceil(hold.seconds * price.microsPerUnit);
    if (billing.metered)
      await holdSpeech(
        prisma,
        billing.organizationId,
        scope,
        speechCallId(id),
        provider,
        price.model,
        heldMicros,
      );
    await recordSpeechCost(
      prisma,
      id,
      scope,
      billing.organizationId,
      provider,
      "live",
      price,
      heldMicros,
    );
    return hold.seconds;
  });
  return { id, seconds };
}

/**
 * Reserves the next hold of a live session that is still running. Returns the seconds it adds,
 * 0 when nothing more can be funded. Speech that is only recorded keeps its one hold.
 */
export async function renewLiveSpeech(
  prisma: PrismaClient,
  id: string,
  segment: number,
  price: SpeechPrice,
  longestSeconds: number,
): Promise<number> {
  return runAsSystem("Renew a live speech session's hold", async () => {
    const row = await prisma.speechCost.findUnique({
      where: { id },
      select: { userId: true, spaceId: true, provider: true, state: true },
    });
    if (!row || row.state !== "pending") return 0;
    const billing = await speechBilling(prisma, row.spaceId);
    if (!billing.metered) return 0;
    const { seconds } = await liveHoldSeconds(prisma, billing, row.userId, price, longestSeconds);
    if (seconds < 1) return 0;
    const heldMicros = Math.ceil(seconds * price.microsPerUnit);
    try {
      await holdSpeech(
        prisma,
        billing.organizationId,
        row,
        speechCallId(id, segment),
        row.provider,
        price.model,
        heldMicros,
      );
    } catch (error) {
      if (error instanceof ClientError) return 0;
      throw error;
    }
    await prisma.$executeRaw`UPDATE speech_costs SET
      "reservedMicros" = "reservedMicros" + ${BigInt(heldMicros)},
      "accountedMicros" = "accountedMicros" + ${BigInt(heldMicros)}, "updatedAt" = now()
      WHERE id = ${id} AND state = 'pending'`;
    return seconds;
  });
}

/** How long a live session has run, so an interrupted one is charged to its last known second. */
export async function recordLiveSpeechProgress(prisma: PrismaClient, id: string, seconds: number) {
  await runAsSystem(
    "Record a live speech session's progress",
    () =>
      prisma.$executeRaw`UPDATE speech_costs SET units = ${seconds}, "updatedAt" = now()
      WHERE id = ${id} AND state = 'pending' AND operation = 'live'`,
  );
}

/**
 * Charges `micros` of provider cost, or the holds in full when unknown, across a request's holds
 * in the order they were reserved; the last takes any overage.
 */
async function settleSpeechHoldsTx(
  tx: Prisma.TransactionClient,
  id: string,
  micros: number | null,
  reconcile = false,
) {
  const base = speechCallId(id);
  const entries = await tx.billingEntry.findMany({
    where: reconcile
      ? { OR: [{ id: base }, { id: { startsWith: `${base}:` } }] }
      : pendingTimedHoldsWhere(base),
    select: { id: true, amountMicros: true, priceMultiple: true },
    orderBy: { createdAt: "asc" },
  });
  let left = micros;
  for (const [index, entry] of entries.entries()) {
    const multiple = entry.priceMultiple ?? 1;
    const held = Number(-entry.amountMicros) / multiple;
    const charged =
      left === null ? held : index === entries.length - 1 ? left : Math.min(left, held);
    if (left !== null) left -= charged;
    await settleCreditsTx(tx, entry.id, (charged * multiple) / MICROS_PER_DOLLAR, reconcile);
    await tx.billingEntry.updateMany({
      where: { id: entry.id },
      data: { reconciliationState: "complete", nextReconcileAt: null },
    });
  }
}

/** Computed list-price costs are estimates, never a claim of an invoice-confirmed charge. */
export async function settleSpeech(
  prisma: Pick<PrismaClient, "$transaction">,
  id: string,
  usage: VoiceUsage | undefined,
  providerRequestId?: string,
) {
  const context = currentDbContext();
  if (!context) throw new Error("Speech settlement requires account context");
  await runAsSystem("Settle operator-funded speech within the authenticated scope", () =>
    prisma.$transaction(
      (tx) => settleSpeechTx(tx, context, id, usage, providerRequestId),
      CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
    ),
  );
}

async function settleSpeechTx(
  tx: Prisma.TransactionClient,
  context: DbContext,
  id: string,
  usage: VoiceUsage | undefined,
  providerRequestId?: string,
) {
  const [row] = await tx.$queryRaw<
    Array<{
      userId: string;
      spaceId: string;
      model: string;
      unit: string;
      operation: string;
      calculatedMicros: string | null;
      reservedMicros: bigint;
    }>
  >`SELECT "userId", "spaceId", model, unit, operation, "reservedMicros",
  ceil(${usage && Number.isFinite(usage.units) && usage.units >= 0 ? String(usage.units) : null}::numeric
    * ("microsPerUnit"::text)::numeric)::text AS "calculatedMicros" FROM speech_costs
  WHERE id = ${id} AND state = 'pending' FOR UPDATE`;
  if (!row) return;
  if (
    context.kind === "tenant" &&
    (row.userId !== context.userId || row.spaceId !== context.spaceId)
  )
    throw new ClientError("FORBIDDEN", "Speech settlement requires the owning account context");
  const safeUsage = usage ? (sanitizeJsonValue(usage) as VoiceUsage) : undefined;
  const matches =
    safeUsage &&
    safeUsage.model === row.model &&
    safeUsage.unit === row.unit &&
    // Token totals do not encode the distinct prices of text/audio input and output.
    (safeUsage.unit !== "tokens" || safeUsage.units === 0) &&
    Number.isFinite(safeUsage.units) &&
    safeUsage.units >= 0;
  // Decimal multiplication avoids rounding an exact integer up due to binary floats.
  const live =
    row.operation === "live" && safeUsage?.live?.model === row.model ? safeUsage.live : undefined;
  const calculated =
    matches && row.calculatedMicros !== null
      ? (live?.estimatedMicros ?? Number(row.calculatedMicros))
      : null;
  const micros =
    calculated !== null && calculated >= 0 && Number.isSafeInteger(calculated) ? calculated : null;
  // An unknown cost charges the holds in full until an operator confirms what it was.
  await tx.$executeRaw`UPDATE speech_costs SET
  state = ${micros !== null ? "estimated" : "unresolved"},
  units = ${safeUsage?.units ?? null}, "observedModel" = ${safeUsage?.model ?? null},
  "observedUnit" = ${safeUsage?.unit ?? null}, "costMicros" = ${micros},
  "accountedMicros" = ${micros !== null ? BigInt(micros) : row.reservedMicros},
  "billableUnits" = ${safeUsage ? JSON.stringify(safeUsage) : null}::jsonb,
  "providerRequestId" = ${providerRequestId === undefined ? null : storedText(providerRequestId)},
  "updatedAt" = now()
  WHERE id = ${id}`;
  await settleSpeechHoldsTx(tx, id, micros);
}

/**
 * Settles a speech hold the request never settled, once it has gone quiet: a live session at its
 * last reported second, any other request at its holds in full, which only an operator's evidence
 * corrects. A hold whose request already settled, or was never recorded, is returned. Returns
 * when to look again while the request may still be running. Runs as system.
 */
export async function reconcileSpeechHold(
  prisma: PrismaClient,
  id: string,
  now = new Date(),
): Promise<Date | null> {
  const row = await prisma.speechCost.findUnique({
    where: { id },
    select: { state: true, operation: true, model: true, units: true, updatedAt: true },
  });
  if (row?.state !== "pending") {
    await prisma.$transaction(
      (tx) => settleSpeechHoldsTx(tx, id, 0),
      CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
    );
    return null;
  }
  const quietUntil = row.updatedAt.getTime() + SPEECH_STALE_MS;
  if (quietUntil > now.getTime()) return new Date(quietUntil);
  const usage =
    row.operation === "live"
      ? { model: row.model, unit: "seconds" as const, units: row.units ?? 0 }
      : undefined;
  await prisma.$transaction(
    (tx) => settleSpeechTx(tx, { kind: "system", reason: "reconcile speech" }, id, usage),
    CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
  );
  return null;
}

/** Operator reconciliation only. Zero is valid solely with evidence that no charge occurred. */
export async function confirmSpeechCost(
  prisma: Pick<PrismaClient, "$transaction">,
  id: string,
  evidence: { costMicros: bigint; source: string; reference: string },
) {
  const context = currentDbContext();
  if (!context) throw new Error("Speech reconciliation requires system context");
  if (context.kind !== "system")
    throw new ClientError("FORBIDDEN", "Speech reconciliation requires system context");
  if (evidence.costMicros < 0n || !evidence.source || !evidence.reference)
    throw new ClientError("BAD_REQUEST", "Invalid speech cost evidence");
  const source = storedText(evidence.source);
  const reference = storedText(evidence.reference);
  await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<
      Array<{
        userId: string;
        accountedMicros: bigint;
        state: string;
        costMicros: bigint | null;
        confirmationReference: string | null;
        confirmationSource: string | null;
      }>
    >`
      SELECT "userId", "accountedMicros", state, "costMicros", "confirmationReference", "confirmationSource"
      FROM speech_costs WHERE id = ${id} FOR UPDATE`;
    if (!row) throw new ClientError("NOT_FOUND", "Speech cost not found");
    if (row.state === "confirmed") {
      if (
        row.costMicros !== evidence.costMicros ||
        row.confirmationReference !== reference ||
        row.confirmationSource !== source
      )
        throw new ClientError("CONFLICT", "Speech cost already confirmed with different evidence");
      return;
    }
    await tx.$executeRaw`UPDATE speech_costs SET state = 'confirmed',
      "costMicros" = ${evidence.costMicros}, "accountedMicros" = ${evidence.costMicros},
      "confirmationSource" = ${source}, "confirmationReference" = ${reference},
      "updatedAt" = now() WHERE id = ${id}`;
    await settleSpeechHoldsTx(tx, id, Number(evidence.costMicros), true);
  }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
}
