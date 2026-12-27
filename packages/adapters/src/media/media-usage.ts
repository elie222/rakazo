import type { MediaGenerationProvider } from "@rakazo/adapter-kit";
import {
  BillingKindLimitError,
  ClientError,
  MODEL_CREDIT_CAP_REACHED_ERROR,
  MODEL_CREDITS_EXHAUSTED_ERROR,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  billingConfiguration,
  customerPriceUsd,
  ensureUnifiedPlanAllowance,
  reserveMediaHold,
  unexpiredCreditBalance,
} from "@rakazo/db";
import type { MediaSourceDeps, ResolvedMediaSource } from "./media-sources.js";
import { resolveRunMediaSources } from "./media-sources.js";
import { MEDIA_REFUSALS } from "./media-usage.prompt.js";

/** What a hosted generation holds: the most the provider charges for it, before the multiple. */
type MediaHold = { organizationId: string; micros: number };

type MediaKind = "image" | "video";
type MediaRun = { id: string; botId: string; userId: string; spaceId: string };

/**
 * Prices and holds the deployment's hosted generations on the organization's credit ledger. Media
 * made with the owner's own connection is billed to them by its provider, so it has none.
 */
export interface MediaBilling {
  /** The hold for a new submission, null where nothing is metered, or why it is refused. */
  price(
    kind: MediaKind,
    inputImages?: number,
    videoMicros?: number,
  ): Promise<{ hold: MediaHold | null } | { error: string }>;
  /** Reserves the hold under the submitted job before the provider is asked; an error refuses it. */
  reserve(jobId: string, kind: MediaKind, hold: MediaHold): Promise<{ error: string } | undefined>;
}

/**
 * What a new hosted generation holds, or why it cannot be submitted. Nothing is held where billing
 * is off or the provider costs nothing. A balance that cannot pay the price is refused here; the
 * reservation decides the rest (kind limits, member budgets, concurrent holds).
 */
async function priceMediaGeneration(
  prisma: PrismaClient,
  provider: MediaGenerationProvider,
  spaceId: string,
  kind: MediaKind,
  inputImages = 0,
  videoMicros = provider.prices.videoMicros,
): Promise<{ hold: MediaHold | null } | { error: string }> {
  // Each picture sent in is priced at most as high as one made, which bounds an edit's cost.
  const micros = kind === "video" ? videoMicros : provider.prices.imageMicros * (1 + inputImages);
  if (micros <= 0 || !billingConfiguration()) return { hold: null };
  const [settings, space] = await Promise.all([
    prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { modelCreditsEnabled: true },
    }),
    prisma.space.findUnique({ where: { id: spaceId }, select: { organizationId: true } }),
  ]);
  if (!settings?.modelCreditsEnabled) return { hold: null };
  if (!space) return { error: MEDIA_REFUSALS.unavailable };
  const { organizationId } = space;
  // A new monthly window's included credits are granted on first use; count them as reserving would.
  await ensureUnifiedPlanAllowance(prisma, organizationId);
  const credits = await unexpiredCreditBalance(prisma, organizationId);
  const priceMicros = BigInt(Math.ceil(customerPriceUsd(kind, micros)));
  if (credits.balanceMicros < priceMicros)
    return { error: await refusal(prisma, organizationId, MEDIA_REFUSALS.balance(kind)) };
  return { hold: { organizationId, micros } };
}

/** A trial is told media comes with the paid plan; anyone else why the credits could not pay. */
async function refusal(prisma: PrismaClient, organizationId: string, reason: string) {
  const billing = await prisma.billingAccount.findUnique({
    where: { organizationId },
    select: { status: true },
  });
  return billing?.status === "trialing" ? MEDIA_REFUSALS.trial : reason;
}

export function hostedMediaBilling(
  prisma: PrismaClient,
  source: ResolvedMediaSource,
  run: MediaRun,
): MediaBilling | undefined {
  if (source.record.kind !== "hosted") return undefined;
  return {
    price: (kind, inputImages, videoMicros) =>
      priceMediaGeneration(prisma, source.provider, run.spaceId, kind, inputImages, videoMicros),
    async reserve(jobId, kind, hold) {
      try {
        await reserveMediaHold(prisma, kind, hold.organizationId, jobId, hold.micros, {
          userId: run.userId,
          spaceId: run.spaceId,
          botId: run.botId,
          runId: run.id,
          provider: source.provider.id,
        });
        return undefined;
      } catch (error) {
        const reason =
          error instanceof BillingKindLimitError
            ? MEDIA_REFUSALS.limit(kind)
            : error instanceof ClientError
              ? error.message
              : error instanceof Error &&
                  [MODEL_CREDITS_EXHAUSTED_ERROR, MODEL_CREDIT_CAP_REACHED_ERROR].includes(
                    error.message,
                  )
                ? MEDIA_REFUSALS.balance(kind)
                : undefined;
        if (!reason) throw error;
        return { error: await refusal(prisma, hold.organizationId, reason) };
      }
    },
  };
}

async function imageSource(deps: MediaSourceDeps, scope: { userId: string; spaceId: string }) {
  return (await resolveRunMediaSources(deps, scope)).image?.();
}

/** The picker reflects configured tools. Credits can change without a settings change. */
export async function imageGenerationAvailable(...args: Parameters<typeof imageSource>) {
  return Boolean(await imageSource(...args));
}

export async function avatarDesignerRefusal(
  deps: MediaSourceDeps & { prisma: PrismaClient },
  scope: { userId: string; spaceId: string },
) {
  const source = await imageSource(deps, scope);
  if (!source) return "Image generation is unavailable in this Space";
  if (source.record.kind !== "hosted") return;
  const price = await priceMediaGeneration(deps.prisma, source.provider, scope.spaceId, "image");
  if ("error" in price) return price.error;
}
