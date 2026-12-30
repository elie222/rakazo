import type {
  AdapterContext,
  GeneratedMedia,
  MediaGenerationProvider,
  MediaSourceImage,
  MediaVideoJob,
} from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { messageBlockForArtifact } from "@rakazo/core";
import type { ExternalEffect, Prisma, PrismaClient } from "@rakazo/db";
import { isUniqueViolation, readJsonColumn, releaseMediaHold } from "@rakazo/db";
import { z } from "zod";
import {
  mediaPromptSchema,
  validateGeneratedMedia,
  videoDurationSchema,
} from "./media-generation-provider.js";
import type { MediaSourceRecord } from "./media-sources.js";
import type { OwnKeyMediaSpend } from "./media-spend.js";
import type { MediaBilling } from "./media-usage.js";
import { MEDIA_REFUSALS } from "./media-usage.prompt.js";

export const MEDIA_JOB_KIND = "media_generation_job";
export const MEDIA_UNAVAILABLE = MEDIA_REFUSALS.unavailable;
export const VIDEO_JOB_UNAVAILABLE = "Video job is unavailable.";
export const IMAGE_EDITS_UNAVAILABLE = "The image model can't change an attached picture.";
/** Enough images for a set of options in one turn; videos cost far more. */
const SUBMISSIONS_PER_RUN = { image: 8, video: 2 };
const FILE_EXTENSIONS: Record<GeneratedMedia["mimeType"], string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
};
const savedJob = z.object({
  provider: z.string(),
  jobId: z.string().optional(),
  artifactId: z.string().optional(),
});
const savedCharge = z.object({
  videoMicros: z.number().int().nonnegative().optional(),
  /** The provider price a ledger hold was reserved for, under `media:<job id>`. */
  heldMicros: z.number().int().positive().optional(),
});

function formatSupportedDurations(durations: readonly number[]): string {
  const sorted = [...new Set(durations.filter((n) => Number.isInteger(n) && n > 0))].sort(
    (a, b) => a - b,
  );
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let end = i;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end]! + 1) end++;
    if (end - i >= 2) {
      parts.push(`${sorted[i]}–${sorted[end]}`);
    } else {
      for (let j = i; j <= end; j++) parts.push(String(sorted[j]));
    }
    i = end + 1;
  }
  return parts.join(", ");
}

function savedMediaPrice(effect: Pick<ExternalEffect, "id" | "request">) {
  return readJsonColumn(
    savedCharge,
    effect.request,
    { table: "external_effects", column: "request", id: effect.id },
    "reject",
  );
}

/** A failed submission returns its hold to the credit balance. */
async function failSubmission(
  prisma: PrismaClient,
  id: string,
  provider: string,
  stage: "provider" | "validation" | "attachment",
  error: unknown,
  signal: AbortSignal,
  held: boolean,
) {
  const diagnostic = error instanceof MediaGenerationError && error.diagnostic;
  const code = signal.aborted
    ? "aborted"
    : error instanceof MediaGenerationError
      ? error.code
      : "unknown";
  const failed = await prisma.externalEffect.updateMany({
    where: { id, status: "media_submitting" },
    data: {
      status: "media_failed",
      result: { provider, failure: { stage, code, ...(diagnostic && { diagnostic }) } },
    },
  });
  if (failed.count && held) await prisma.$transaction((tx) => releaseMediaHold(tx, id));
}

export async function generateMediaFromTool(options: {
  name: "generate_image" | "generate_video";
  args: Record<string, unknown>;
  executionId: string;
  /** Recover only persisted state; never submit a new billed generation. */
  recoverOnly?: boolean;
  /** Pictures for a new image to start from; the first is the one to change. */
  images?: readonly MediaSourceImage[];
  /** Resolve only for a new submission, after checking for a prior job. */
  readVideoReference?: (name: string) => Promise<MediaSourceImage | string>;
  provider: MediaGenerationProvider;
  /** Saved with a new job, so later checks rebuild its provider and metering knows who paid. */
  source: MediaSourceRecord;
  prisma: PrismaClient;
  context: AdapterContext;
  run: { id: string; threadId: string; botId: string; userId: string; spaceId: string };
  /** Saved with a new job so background delivery skips a chat that was cleared since. */
  threadGeneration?: number;
  attach: (
    output: GeneratedMedia,
    name: string,
    job: {
      id: string;
      result: { provider: string; jobId?: string };
      /** Settles the job's ledger hold at this provider cost. */
      hold?: { costMicros: number };
      spend?: OwnKeyMediaSpend;
    },
  ) => Promise<{ artifactId: string; block: MessageBlock }>;
  publish: (block: MessageBlock, jobId: string, artifactId: string) => Promise<unknown>;
  /** Commits with a video's provider failure, so whatever follows it cannot be lost. */
  onSettled?: (tx: Prisma.TransactionClient, status: "failed") => Promise<void>;
  /** Holds a new submission's price on the credit ledger, or refuses it; without one nothing is charged. */
  billing?: MediaBilling;
}) {
  const { provider, prisma, context, run, args } = options;
  const video = options.name === "generate_video";
  if (!(video ? provider.capabilities.video : provider.capabilities.images))
    return { error: MEDIA_UNAVAILABLE };
  const images = video ? [] : (options.images ?? []);
  if (images.length && !provider.capabilities.imageEdits) return { error: IMAGE_EDITS_UNAVAILABLE };
  // Before any submission slot is taken, so a refused edit leaves the run's slots whole.
  if (images.length && !((await provider.acceptsImageEdits?.()) ?? true))
    return { error: IMAGE_EDITS_UNAVAILABLE };
  try {
    if (
      args.jobId !== undefined &&
      (!video ||
        typeof args.jobId !== "string" ||
        !args.jobId ||
        args.jobId.length > 200 ||
        args.referenceImage !== undefined ||
        args.durationSeconds !== undefined ||
        args.prompt !== undefined)
    ) {
      return { error: "Use a prompt to submit or jobId alone to poll a video." };
    }
    const duration = videoDurationSchema.optional().safeParse(args.durationSeconds);
    if (!duration.success || (!video && duration.data !== undefined))
      return { error: "Video duration must be a positive whole number of seconds." };
    const durationSeconds = duration.data;
    let reference: MediaSourceImage | undefined;
    let reservation: ExternalEffect | null = null;
    let polling = false;
    if (video && typeof args.jobId === "string") {
      reservation = await prisma.externalEffect.findFirst({
        where: {
          id: args.jobId,
          kind: MEDIA_JOB_KIND,
          spaceId: run.spaceId,
          run: { userId: run.userId, botId: run.botId, threadId: run.threadId },
        },
      });
      if (!reservation) return { error: VIDEO_JOB_UNAVAILABLE };
      const saved = savedJob.safeParse(reservation.result);
      if (!saved.success || saved.data.provider !== provider.id)
        return {
          error:
            "Video job provider changed or submission is uncertain. Do not resubmit automatically.",
        };
      if (saved.data.artifactId && reservation.status === "media_completed")
        return { status: "completed", artifactId: saved.data.artifactId };
      if (reservation.status === "media_failed") return { status: "failed" };
      if (!saved.data.jobId && !saved.data.artifactId)
        return { error: "Submission is uncertain. Do not resubmit automatically." };
    } else {
      const prior = await prisma.externalEffect.findFirst({
        where: {
          runId: run.id,
          kind: MEDIA_JOB_KIND,
          request: { path: ["executionId"], equals: options.executionId },
        },
      });
      if (prior) {
        const saved = savedJob.safeParse(prior.result);
        if (saved.success && saved.data.artifactId) {
          if (prior.status === "media_completed")
            return { status: "completed", artifactId: saved.data.artifactId };
          reservation = prior;
        } else {
          if (video && saved.success && saved.data.jobId)
            return {
              jobId: prior.id,
              status: prior.status === "media_failed" ? "failed" : "queued",
            };
          if (options.recoverOnly) return undefined;
          return {
            jobId: prior.id,
            error: "Submission already attempted. Poll a video job; do not resubmit automatically.",
          };
        }
      }
      if (!reservation) {
        if (options.recoverOnly) return undefined;
        const input = mediaPromptSchema.safeParse(args);
        if (!input.success) return { error: "A prompt of 1–4000 characters is required." };
        const referenceName = video ? args.referenceImage : undefined;
        if (referenceName !== undefined) {
          if (typeof referenceName !== "string" || !referenceName.trim())
            return { error: MEDIA_REFUSALS.videoReference };
          if (options.source.kind !== "connection" || !provider.capabilities.videoImageReference)
            return { error: MEDIA_REFUSALS.videoReferenceUnsupported };
        }
        const videoMicros = video ? await provider.quoteVideo?.(durationSeconds) : undefined;
        if (
          video &&
          (provider.quoteVideo || durationSeconds !== undefined) &&
          videoMicros === undefined
        ) {
          const supported = await provider.videoDurations?.();
          const formatted = supported?.length ? formatSupportedDurations(supported) : "";
          return {
            error: formatted
              ? `The selected video model does not support that duration. Supported durations: ${formatted} seconds.`
              : "The selected video model does not support that duration.",
          };
        }
        const kind = video ? "video" : "image";
        const priced = options.billing
          ? await options.billing.price(kind, images.length, videoMicros)
          : { hold: null };
        if ("error" in priced) return { error: priced.error };
        if (referenceName !== undefined) {
          const picture = await options.readVideoReference?.(referenceName);
          if (!picture) return { error: MEDIA_REFUSALS.videoReferenceUnsupported };
          if (typeof picture === "string") return { error: picture };
          reference = picture;
        }
        // A unique slot makes the per-run cap durable even across concurrent calls/restarts.
        const limit = SUBMISSIONS_PER_RUN[video ? "video" : "image"];
        for (let slot = 0; slot < limit; slot++) {
          try {
            reservation = await prisma.externalEffect.create({
              data: {
                spaceId: run.spaceId,
                runId: run.id,
                kind: MEDIA_JOB_KIND,
                idempotencyKey: `media:${run.id}:${video ? "" : "image:"}${slot}`,
                status: "media_submitting",
                request: {
                  tool: options.name,
                  prompt: input.data.prompt,
                  ...(durationSeconds === undefined ? {} : { durationSeconds, videoMicros }),
                  executionId: options.executionId,
                  ...(priced.hold ? { heldMicros: priced.hold.micros } : {}),
                  mediaSource: options.source,
                  ...(options.threadGeneration === undefined
                    ? {}
                    : { threadGeneration: options.threadGeneration }),
                },
                result: { provider: provider.id },
              },
            });
            break;
          } catch (error) {
            if (!isUniqueViolation(error)) throw error;
          }
        }
        if (!reservation)
          return { error: `Media generation limit reached (${limit} submissions per run).` };
        if (priced.hold && options.billing) {
          // A refused hold frees the run's slot; nothing was submitted.
          const held = reservation;
          const release = () => prisma.externalEffect.delete({ where: { id: held.id } });
          const refused = await options.billing
            .reserve(held.id, kind, priced.hold)
            .catch(async (error: unknown) => {
              await release();
              throw error;
            });
          if (refused) {
            await release();
            return { error: refused.error };
          }
        }
      }
    }
    const saved = savedJob.parse(reservation.result);
    if (saved.artifactId) {
      const artifact = await prisma.artifact.findFirst({
        where: { id: saved.artifactId, spaceId: run.spaceId, userId: run.userId, botId: run.botId },
      });
      if (!artifact) return { error: "Generated attachment is unavailable." };
      await options.publish(messageBlockForArtifact(artifact), reservation.id, artifact.id);
      return { status: "completed", artifactId: artifact.id };
    }
    // Read before the provider is asked, so a request that cannot be read discards no output.
    const { heldMicros, videoMicros } = savedMediaPrice(reservation);
    if (video && typeof args.jobId === "string") {
      const claim = await prisma.externalEffect.updateMany({
        where: {
          id: reservation.id,
          OR: [
            { status: "media_pending" },
            { status: "media_polling", updatedAt: { lt: new Date(Date.now() - 5 * 60_000) } },
          ],
        },
        data: { status: "media_polling" },
      });
      if (!claim.count)
        return options.recoverOnly
          ? { jobId: reservation.id, status: "running" }
          : {
              error:
                "Video job is already being checked or needs recovery. Do not resubmit automatically.",
            };
      polling = true;
    }
    let output: MediaVideoJob | { status: "completed"; output: GeneratedMedia };
    try {
      output = video
        ? saved.jobId
          ? await provider.pollVideo(saved.jobId, context)
          : await provider.generateVideo(
              {
                ...mediaPromptSchema.parse(args),
                durationSeconds,
                ...(reference && { images: [reference] }),
              },
              context,
            )
        : {
            status: "completed" as const,
            output: await provider.generateImage(
              { ...mediaPromptSchema.parse(args), ...(images.length ? { images } : {}) },
              context,
            ),
          };
    } catch (error) {
      // Release only this check's claim; a finished or failed job stays settled.
      if (polling)
        await prisma.externalEffect.updateMany({
          where: { id: reservation.id, status: "media_polling" },
          data: { status: "media_pending" },
        });
      // A lost response can still mean a billable video job was accepted.
      else if (
        !video ||
        (error instanceof MediaGenerationError &&
          ["invalid_input", "unsupported", "authentication", "rate_limit"].includes(error.code))
      )
        await failSubmission(
          prisma,
          reservation.id,
          provider.id,
          "provider",
          error,
          context.signal,
          Boolean(heldMicros),
        );
      throw error;
    }
    if (video && "id" in output) {
      const settle = async (tx: Prisma.TransactionClient) => {
        const updated = await tx.externalEffect.updateMany({
          where: {
            id: reservation.id,
            status: polling ? "media_polling" : "media_submitting",
            result: { equals: saved },
          },
          data: {
            status:
              output.status === "failed"
                ? "media_failed"
                : output.status === "completed"
                  ? "media_polling"
                  : "media_pending",
            result: { provider: provider.id, jobId: output.id },
          },
        });
        if (updated.count && output.status === "failed") {
          if (heldMicros) await releaseMediaHold(tx, reservation.id);
          await options.onSettled?.(tx, "failed");
        }
      };
      if (output.status === "failed" && (options.onSettled || heldMicros))
        await prisma.$transaction(settle);
      else await settle(prisma);
    }
    if (output.status !== "completed")
      return {
        jobId: reservation.id,
        status: output.status,
        ...("progress" in output ? { progress: output.progress } : {}),
      };
    const fetched = {
      provider: provider.id,
      ...("id" in output ? { jobId: output.id } : {}),
    };
    let attached: { artifactId: string; block: MessageBlock };
    let stage: "validation" | "attachment" = "validation";
    try {
      validateGeneratedMedia(output.output, video ? "video" : "image");
      context.signal.throwIfAborted();
      stage = "attachment";
      attached = await options.attach(
        output.output,
        `generated-${reservation.id}.${FILE_EXTENSIONS[output.output.mimeType]}`,
        {
          id: reservation.id,
          result: fetched,
          // Charged with the stored output: what the provider reported it cost, else the saved price.
          ...(heldMicros ? { hold: { costMicros: output.output.costMicros ?? heldMicros } } : {}),
          ...(options.source.kind === "connection"
            ? {
                spend: {
                  role: video ? "video" : "image",
                  provider: provider.id,
                  model: options.source.model,
                  costMicros:
                    output.output.costMicros ??
                    (provider.pricesListed?.[video ? "video" : "image"]
                      ? video
                        ? (videoMicros ?? provider.prices.videoMicros)
                        : provider.prices.imageMicros * (1 + images.length)
                      : undefined),
                  estimated: output.output.costMicros === undefined,
                },
              }
            : {}),
        },
      );
    } catch (error) {
      // A finished video that could not be stored releases its claim, so a later check retries
      // it and the deadline can still report it failed.
      if (video && "id" in output)
        await prisma.externalEffect.updateMany({
          where: { id: reservation.id, status: "media_polling", result: { equals: fetched } },
          data: { status: "media_pending" },
        });
      if (!video)
        await failSubmission(
          prisma,
          reservation.id,
          provider.id,
          stage,
          error,
          context.signal,
          Boolean(heldMicros),
        );
      throw error;
    }
    await options.publish(attached.block, reservation.id, attached.artifactId);
    return { status: "completed", artifactId: attached.artifactId };
  } catch (error) {
    context.signal.throwIfAborted();
    return {
      error:
        error instanceof MediaGenerationError
          ? error.message
          : "Media generation failed. Submission may have been accepted; do not retry automatically.",
    };
  }
}
