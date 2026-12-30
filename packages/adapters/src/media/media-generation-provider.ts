import { setTimeout as delay } from "node:timers/promises";
import type {
  AdapterContext,
  GeneratedMedia,
  MediaGenerationInput,
  MediaGenerationProvider,
  MediaVideoJob,
} from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { deadlineSignal, ResponseTooLargeError } from "@rakazo/core";
import { z } from "zod";
import type { ResolveHostname } from "../web/web-ssrf.js";
import { fetchSafeWebBytes } from "../web/web-ssrf.js";
import { FAKE_VIDEO_BASE64 } from "./fake-media-assets.js";

export function mediaHttpError(status: number, submitting = false): MediaGenerationError {
  if (submitting && (status === 400 || status === 422))
    return new MediaGenerationError("invalid_input", `http_${status}`);
  return new MediaGenerationError(
    status === 429
      ? "rate_limit"
      : [401, 403].includes(status)
        ? "authentication"
        : "provider_failure",
    `http_${status}`,
  );
}

/** Generated images stay within the inline image cap regardless of chunked file uploads. */
export const GENERATED_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const GENERATED_IMAGE_MAX_BASE64_LENGTH = Math.ceil(GENERATED_IMAGE_MAX_BYTES / 3) * 4;
/** Generated clips are server-side artifacts, not base64 chat uploads. */
export const GENERATED_VIDEO_MAX_BYTES = 50 * 1024 * 1024;
export const videoDurationSchema = z.number().int().positive();
export const mediaPromptSchema = z.object({ prompt: z.string().trim().min(1).max(4000) });
/** The image formats a generated image may arrive in; anything else is refused. */
export const GENERATED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set<GeneratedMedia["mimeType"]>([
  "image/png",
  "image/jpeg",
  "image/webp",
]);
export function validateGeneratedMedia(output: GeneratedMedia, kind: "image" | "video") {
  const supported =
    kind === "video"
      ? output.mimeType === "video/mp4"
      : GENERATED_IMAGE_MIME_TYPES.has(output.mimeType);
  if (!supported || !output.bytes.byteLength) {
    throw new MediaGenerationError("provider_failure");
  }
  if (
    output.bytes.byteLength >
    (kind === "video" ? GENERATED_VIDEO_MAX_BYTES : GENERATED_IMAGE_MAX_BYTES)
  ) {
    throw new MediaGenerationError("output_limit");
  }
}

async function boundedBytes(response: Response, limit: number): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new MediaGenerationError("output_limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new MediaGenerationError("provider_failure");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw new MediaGenerationError("output_limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

const queueJob = z.object({
  request_id: z.string().min(1),
  status_url: z.string(),
  response_url: z.string(),
});
const savedQueueJob = z.object({ status: z.string(), response: z.string() });
const queueStatus = z.object({
  status: z.enum(["IN_QUEUE", "IN_PROGRESS", "COMPLETED"]),
  error: z.unknown().optional(),
});
const fileResult = z.object({ url: z.string().url() });

/**
 * What a generation from a model an adapter has no price for is assumed to cost, in micro-dollars:
 * as much as the dearer common models, so the balance is never checked against too little.
 */
export const UNKNOWN_MODEL_PRICES = { imageMicros: 200_000, videoMicros: 800_000 };

/** fal's prices at the defaults this adapter requests, in micro-dollars. */
const FAL_IMAGE_MICROS = new Map([
  // Billed per megapixel, rounded up; the default 1024x768 is one.
  ["fal-ai/flux/schnell", 3_000],
  ["fal-ai/flux/dev", 25_000],
]);
// The 65 frames requested, billed at 16 per second and 480p's per-second rate, rounded up.
const FAL_VIDEO_MICROS = new Map([["fal-ai/wan/v2.2-a14b/text-to-video", 163_000]]);

/** fal queue HTTP protocol; model-specific parameters stay within this adapter. */
export class FalMediaGenerationProvider implements MediaGenerationProvider {
  readonly id = "fal";
  readonly capabilities;
  readonly prices;
  readonly pricesListed;
  private readonly baseUrl: string;
  constructor(
    private readonly options: {
      apiKey: string;
      baseUrl?: string;
      imageModel?: string;
      videoModel?: string;
      fetch?: typeof fetch;
      resolveHostname?: ResolveHostname;
    },
  ) {
    const url = new URL(options.baseUrl ?? "https://queue.fal.run");
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid media generation base URL");
    this.baseUrl = url.href.replace(/\/$/, "");
    for (const model of [options.imageModel, options.videoModel]) {
      if (model && !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/.test(model))
        throw new Error("Invalid media model endpoint");
    }
    this.capabilities = {
      images: Boolean(options.imageModel),
      video: Boolean(options.videoModel),
      offline: false,
    };
    this.prices = {
      imageMicros:
        FAL_IMAGE_MICROS.get(options.imageModel ?? "") ?? UNKNOWN_MODEL_PRICES.imageMicros,
      videoMicros:
        FAL_VIDEO_MICROS.get(options.videoModel ?? "") ?? UNKNOWN_MODEL_PRICES.videoMicros,
    };
    this.pricesListed = {
      image: FAL_IMAGE_MICROS.has(options.imageModel ?? ""),
      video: FAL_VIDEO_MICROS.has(options.videoModel ?? ""),
    };
  }
  private path(raw: string) {
    const url = new URL(raw, `${this.baseUrl}/`);
    if (
      url.origin !== new URL(this.baseUrl).origin ||
      !url.href.startsWith(`${this.baseUrl}/`) ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new MediaGenerationError("provider_failure");
    return url.href;
  }
  private async request(path: string, context: AdapterContext, body?: unknown): Promise<unknown> {
    context.signal.throwIfAborted();
    try {
      const response = await (this.options.fetch ?? fetch)(this.path(path), {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Key ${this.options.apiKey}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: deadlineSignal(30_000, context.signal),
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw mediaHttpError(response.status, body !== undefined);
      }
      return JSON.parse(new TextDecoder().decode(await boundedBytes(response, 100_000)));
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof MediaGenerationError) throw error;
      throw new MediaGenerationError("provider_failure");
    }
  }
  private async submit(input: MediaGenerationInput, video: boolean, context: AdapterContext) {
    const model = video ? this.options.videoModel : this.options.imageModel;
    if (!model) throw new MediaGenerationError("unsupported");
    const parsed = mediaPromptSchema.safeParse(input);
    if (!parsed.success) throw new MediaGenerationError("invalid_input");
    const job = queueJob.safeParse(
      await this.request(`${this.baseUrl}/${model}`, context, {
        prompt: parsed.data.prompt,
        ...(video
          ? { num_frames: 65, frames_per_second: 16, resolution: "480p" }
          : { num_images: 1, image_size: "square", output_format: "png" }),
      }),
    );
    if (!job.success) throw new MediaGenerationError("provider_failure");
    return JSON.stringify({
      status: this.path(job.data.status_url),
      response: this.path(job.data.response_url),
    });
  }
  private async poll(id: string, context: AdapterContext) {
    let job: z.infer<typeof savedQueueJob>;
    try {
      job = savedQueueJob.parse(JSON.parse(id));
    } catch {
      throw new MediaGenerationError("invalid_input");
    }
    const status = queueStatus.safeParse(await this.request(job.status, context));
    if (!status.success) throw new MediaGenerationError("provider_failure");
    if (status.data.error) return { status: "failed" as const };
    if (status.data.status !== "COMPLETED")
      return {
        status: status.data.status === "IN_QUEUE" ? ("queued" as const) : ("running" as const),
      };
    return { status: "completed" as const, value: await this.request(job.response, context) };
  }
  private async download(
    value: unknown,
    video: boolean,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    const parsed = (
      video
        ? z.object({ video: fileResult }).transform((v) => v.video)
        : z.object({ images: z.array(fileResult).length(1) }).transform((v) => v.images[0]!)
    ).safeParse(value);
    if (!parsed.success) throw new MediaGenerationError("provider_failure");
    try {
      // Output URLs are untrusted. Pin public DNS, reject private addresses and redirects;
      // no API credential is ever sent to the output host.
      const result = await fetchSafeWebBytes(parsed.data.url, {
        fetch: this.options.fetch,
        resolveHostname: this.options.resolveHostname,
        signal: context.signal,
        maxBytes: video ? GENERATED_VIDEO_MAX_BYTES : GENERATED_IMAGE_MAX_BYTES,
        maxRedirects: 0,
        timeoutMs: 60_000,
      });
      const mimeType = video ? "video/mp4" : "image/png";
      if (result.contentType?.split(";")[0]?.trim().toLowerCase() !== mimeType)
        throw new MediaGenerationError("provider_failure");
      const output = { bytes: result.body, mimeType } as GeneratedMedia;
      validateGeneratedMedia(output, video ? "video" : "image");
      return output;
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof MediaGenerationError) throw error;
      throw new MediaGenerationError(
        error instanceof ResponseTooLargeError ? "output_limit" : "provider_failure",
      );
    }
  }
  async generateImage(
    input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    context = {
      ...context,
      signal: deadlineSignal(180_000, context.signal),
    };
    const id = await this.submit(input, false, context);
    for (let attempt = 0; attempt < 120; attempt++) {
      const job = await this.poll(id, context);
      if (job.status === "completed") return this.download(job.value, false, context);
      if (job.status === "failed") throw new MediaGenerationError("provider_failure");
      await delay(1000, undefined, { signal: context.signal });
    }
    throw new MediaGenerationError("provider_failure");
  }
  async videoDurations() {
    return [4] as const;
  }
  async quoteVideo(seconds = 4) {
    return seconds === 4 ? this.prices.videoMicros : undefined;
  }
  async generateVideo(
    input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<MediaVideoJob> {
    if (input.durationSeconds !== undefined && input.durationSeconds !== 4)
      throw new MediaGenerationError("unsupported");
    return { id: await this.submit(input, true, context), status: "queued" };
  }
  async pollVideo(id: string, context: AdapterContext): Promise<MediaVideoJob> {
    const job = await this.poll(id, context);
    return job.status === "completed"
      ? { id, status: "completed", output: await this.download(job.value, true, context) }
      : { id, status: job.status };
  }
}

/** Deterministic provider; no network or billing. */
export class FakeMediaGenerationProvider implements MediaGenerationProvider {
  readonly id = "fake";
  readonly capabilities = { images: true, video: true, offline: true, imageEdits: true };
  readonly prices = { imageMicros: 0, videoMicros: 0 };
  async generateImage(
    _input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    context.signal.throwIfAborted();
    return {
      mimeType: "image/png",
      bytes: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u8AAAAASUVORK5CYII=",
        "base64",
      ),
    };
  }
  async generateVideo(
    _input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<MediaVideoJob> {
    context.signal.throwIfAborted();
    return { id: "fake-video", status: "queued", progress: 0 };
  }
  async pollVideo(id: string, context: AdapterContext): Promise<MediaVideoJob> {
    context.signal.throwIfAborted();
    return {
      id,
      status: "completed",
      output: {
        mimeType: "video/mp4",
        bytes: Buffer.from(FAKE_VIDEO_BASE64, "base64"),
      },
    };
  }
}
