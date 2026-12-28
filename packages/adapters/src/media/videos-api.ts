import type { AdapterContext, MediaGenerationInput, MediaVideoJob } from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import {
  cancelResponseBody,
  deadlineSignal,
  ResponseTooLargeError,
  readResponseWithin,
  withAbort,
} from "@rakazo/core";
import { z } from "zod";
import {
  GENERATED_VIDEO_MAX_BYTES,
  mediaHttpError,
  mediaPromptSchema,
  validateGeneratedMedia,
  videoDurationSchema,
} from "./media-generation-provider.js";

const JOB_ID_PATTERN = /^[\w-]{1,512}={0,2}$/;
const videoJob = z.object({
  id: z.string().regex(JOB_ID_PATTERN),
  status: z.enum([
    "queued",
    "pending",
    "in_progress",
    "completed",
    "failed",
    "cancelled",
    "expired",
  ]),
  progress: z.number().min(0).max(100).optional().catch(undefined),
});
const videoInput = mediaPromptSchema.extend({ durationSeconds: videoDurationSchema.optional() });

/** A job stays on the configured endpoint. Never follow URLs supplied in a job response. */
export class VideosApi {
  constructor(
    private readonly options: {
      baseUrl: string;
      apiKey: string;
      fetch: typeof fetch;
      contentQuery?: string;
      allowBinaryDownload?: boolean;
      costMicros?: (body: unknown) => number | undefined;
    },
  ) {}

  async submit(
    input: MediaGenerationInput,
    context: AdapterContext,
    fields: Record<string, unknown>,
  ): Promise<MediaVideoJob> {
    const parsed = videoInput.safeParse(input);
    if (!parsed.success) throw new MediaGenerationError("invalid_input");
    const { job } = await this.request("", context, { ...fields, prompt: parsed.data.prompt });
    // Save the job before attempting a download, even if it finished during submission.
    return job.status === "completed" ? { id: job.id, status: "running" } : job;
  }

  async poll(id: string, context: AdapterContext): Promise<MediaVideoJob> {
    if (!JOB_ID_PATTERN.test(id)) throw new MediaGenerationError("invalid_input");
    const { job, body } = await this.request(`/${id}`, context);
    if (job.id !== id) throw new MediaGenerationError("provider_failure", "invalid_response");
    if (job.status !== "completed") return job;
    const costMicros = this.options.costMicros?.(body);
    const output = {
      bytes: await this.read(`/${id}/content${this.options.contentQuery ?? ""}`, context, true),
      mimeType: "video/mp4",
      ...(costMicros === undefined ? {} : { costMicros }),
    } as const;
    validateGeneratedMedia(output, "video");
    return { id, status: "completed", output };
  }

  private async request(path: string, context: AdapterContext, fields?: Record<string, unknown>) {
    const bytes = await this.read(path, context, false, fields);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new MediaGenerationError("provider_failure", "invalid_json");
    }
    const parsed = videoJob.safeParse(body);
    if (!parsed.success) throw new MediaGenerationError("provider_failure", "invalid_response");
    const { id, status, progress } = parsed.data;
    if (status === "completed") return { job: { id, status }, body } as const;
    if (status !== "queued" && status !== "pending" && status !== "in_progress")
      return { job: { id, status: "failed" }, body } as const;
    return {
      job: {
        id,
        status: status === "in_progress" ? "running" : "queued",
        ...(progress === undefined ? {} : { progress }),
      },
      body,
    } as const;
  }

  private async read(
    path: string,
    context: AdapterContext,
    content: boolean,
    fields?: Record<string, unknown>,
  ) {
    context.signal.throwIfAborted();
    const signal = deadlineSignal(
      content || fields?.input_reference ? 120_000 : 30_000,
      context.signal,
    );
    try {
      const response = await withAbort(
        this.options.fetch(`${this.options.baseUrl}/videos${path}`, {
          method: fields ? "POST" : "GET",
          headers: {
            ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
            ...(fields ? { "Content-Type": "application/json" } : {}),
          },
          body: fields ? JSON.stringify(fields) : undefined,
          signal,
          redirect: "error",
        }),
        signal,
      );
      if (!response.ok) {
        cancelResponseBody(response);
        throw mediaHttpError(response.status, Boolean(fields));
      }
      const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      const binary = this.options.allowBinaryDownload && type === "application/octet-stream";
      if (content && type !== "video/mp4" && !binary) {
        cancelResponseBody(response);
        throw new MediaGenerationError("provider_failure");
      }
      const bytes = await readResponseWithin(response, {
        maxBytes: content ? GENERATED_VIDEO_MAX_BYTES : 100_000,
        tooLargeMessage: "Video response is too large",
        signal,
      });
      // Some compatible gateways omit the MP4 MIME type. Other media also use ftyp.
      if (content && binary) {
        const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const size = header.length >= 16 ? header.readUInt32BE(0) : 0;
        if (
          size < 16 ||
          size % 4 ||
          size >= bytes.length ||
          !/^ftyp(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(header.toString("latin1", 4, 12))
        )
          throw new MediaGenerationError("provider_failure");
      }
      return bytes;
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof MediaGenerationError) throw error;
      if (error instanceof ResponseTooLargeError) throw new MediaGenerationError("output_limit");
      throw new MediaGenerationError("provider_failure", signal.aborted ? "timeout" : "network");
    }
  }
}
