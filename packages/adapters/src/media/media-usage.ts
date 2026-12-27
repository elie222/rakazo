import type { MediaGenerationProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { allowanceTerms, mediaAllowancePlan, mediaChargedMicros } from "@rakazo/db";
import type { HeldMedia } from "./media-queued.js";
import { queuedMediaHolds } from "./media-queued.js";
import type { MediaSourceDeps, ResolvedMediaSource } from "./media-sources.js";
import { resolveRunMediaSources } from "./media-sources.js";
import { MEDIA_REFUSALS } from "./media-usage.prompt.js";

/** What a submitted hosted generation charges once it completes. */
export type MediaCharge = { organizationId: string; micros: number };

type MediaPrisma = Pick<
  PrismaClient,
  "deploymentSettings" | "organization" | "mediaCharge" | "externalEffect"
>;

/**
 * The organization's media balance this period in micros, with videos still running counted at
 * their price, or null where billing is off and nothing is metered.
 */
export async function mediaBalance(
  prisma: MediaPrisma,
  organizationId: string,
  heldBy?: HeldMedia,
) {
  const plan = await mediaAllowancePlan(prisma, organizationId);
  if (!plan) return null;
  // Read holds first. A job settling between reads still counts as its hold, never twice.
  const queued = await queuedMediaHolds(prisma, organizationId, heldBy);
  const charged = await mediaChargedMicros(prisma, organizationId, plan.since, queued.sources);
  return { limitMicros: plan.limitMicros, usedMicros: charged + queued.micros, trial: plan.trial };
}

/**
 * What a new hosted generation will charge the Space's organization, or why it cannot be
 * submitted. Nothing is charged where billing is off or the provider costs nothing. `heldBy`
 * checks again once the submission holds its price, so concurrent requests cannot
 * overspend.
 */
export async function priceMediaGeneration(
  prisma: MediaPrisma & Pick<PrismaClient, "space">,
  provider: MediaGenerationProvider,
  spaceId: string,
  kind: "image" | "video",
  heldBy?: HeldMedia,
  inputImages = 0,
  videoMicros = provider.prices.videoMicros,
): Promise<{ charge: MediaCharge | null } | { error: string }> {
  // Each picture sent in is priced at most as high as one made, which bounds an edit's cost.
  const micros = kind === "video" ? videoMicros : provider.prices.imageMicros * (1 + inputImages);
  if (micros <= 0) return { charge: null };
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { organizationId: true },
  });
  if (!space) return { error: MEDIA_REFUSALS.unavailable };
  const balance = await mediaBalance(prisma, space.organizationId, heldBy);
  if (!balance) return { charge: null };
  if (balance.trial) return { error: MEDIA_REFUSALS.trial };
  if (!balance.limitMicros) return { error: MEDIA_REFUSALS.noPlan };
  if (balance.limitMicros - balance.usedMicros < (heldBy ? 0 : micros))
    return { error: MEDIA_REFUSALS.balance(kind) };
  return { charge: { organizationId: space.organizationId, micros } };
}

/**
 * Prices a run's generations only when the deployment's hosted provider makes them; media made
 * with the owner's own connection is billed to them by its provider, so it is never priced,
 * refused or charged here.
 */
export function hostedMediaPrice(
  prisma: MediaPrisma & Pick<PrismaClient, "space">,
  source: ResolvedMediaSource,
  spaceId: string,
) {
  if (source.record.kind !== "hosted") return undefined;
  return (
    kind: "image" | "video",
    heldBy?: HeldMedia,
    inputImages?: number,
    videoMicros?: number,
  ) =>
    priceMediaGeneration(prisma, source.provider, spaceId, kind, heldBy, inputImages, videoMicros);
}

/** Which media the provider offers at a price one monthly balance can pay at least once. */
export function mediaWithinAllowance(provider: MediaGenerationProvider) {
  const allowances = allowanceTerms();
  const limit = allowances ? allowances.mediaCents * 10_000 : Number.POSITIVE_INFINITY;
  return {
    images: provider.capabilities.images && provider.prices.imageMicros <= limit,
    video: provider.capabilities.video && provider.prices.videoMicros <= limit,
  };
}

/**
 * The deployment's provider without any media whose one generation costs more than a whole
 * monthly balance where billing meters it, so a bot is never offered a tool that is refused
 * on every call.
 */
export async function hostedMediaWithinAllowance(
  prisma: Pick<PrismaClient, "deploymentSettings">,
  provider: MediaGenerationProvider | undefined,
): Promise<MediaGenerationProvider | undefined> {
  const fits = provider && mediaWithinAllowance(provider);
  const images = provider?.capabilities.images && !fits?.images;
  const video = provider?.capabilities.video && !fits?.video;
  if (!provider || !(images || video)) return provider;
  const settings = await prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { modelCreditsEnabled: true },
  });
  if (!settings?.modelCreditsEnabled) return provider;
  // The same provider, read through its prototype chain, with only these capabilities changed.
  return Object.create(provider, {
    capabilities: {
      value: {
        ...provider.capabilities,
        images: provider.capabilities.images && !images,
        video: provider.capabilities.video && !video,
      },
    },
  }) as MediaGenerationProvider;
}

async function imageSource(
  deps: MediaSourceDeps & { prisma: Pick<PrismaClient, "deploymentSettings"> },
  scope: { userId: string; spaceId: string },
) {
  const mediaGeneration = await hostedMediaWithinAllowance(deps.prisma, deps.mediaGeneration);
  const image = (await resolveRunMediaSources({ ...deps, mediaGeneration }, scope)).image;
  return image?.();
}

/** The picker reflects configured tools. The balance can reset without a settings change. */
export async function imageGenerationAvailable(...args: Parameters<typeof imageSource>) {
  return Boolean(await imageSource(...args));
}

export async function avatarDesignerRefusal(
  deps: MediaSourceDeps & { prisma: MediaPrisma & Pick<PrismaClient, "space"> },
  scope: { userId: string; spaceId: string },
) {
  const source = await imageSource(deps, scope);
  if (!source) return "Image generation is unavailable in this Space";
  if (source.record.kind !== "hosted") return;
  const price = await priceMediaGeneration(deps.prisma, source.provider, scope.spaceId, "image");
  if ("error" in price) return price.error;
}
