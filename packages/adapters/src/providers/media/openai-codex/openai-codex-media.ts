import type {
  AdapterContext,
  GeneratedMedia,
  MediaGenerationInput,
  MediaGenerationProvider,
  MediaVideoJob,
} from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BASE64_LENGTH } from "@rakazo/contracts";
import { deadlineSignal, ResponseTooLargeError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { createParser } from "eventsource-parser";
import {
  checkMediaModelId,
  decodeGeneratedImage,
  imageDataUrl,
  mediaBaseUrl,
  mediaHttpError,
} from "../../../media/images-api.js";
import { mediaPromptSchema } from "../../../media/media-generation-provider.js";
import { codexComputeResidency } from "../../../runtime/pi/models/model-auth-resolution.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";
import { CODEX_IMAGE_GENERATION_INSTRUCTIONS } from "./openai-codex-media.prompt.js";

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const CODEX_RESIDENCY_HEADER = "x-openai-internal-codex-residency";
const IMAGE_DEADLINE_MS = 180_000;
/**
 * Room for two copies of an attachment-sized base64 image (output_item.done plus response.completed)
 * plus SSE framing and any reasoning/text events around them.
 */
const MAX_SSE_BYTES = 2 * Math.ceil(ATTACHMENT_MAX_BASE64_LENGTH * (1 + 4 / 64)) + 512 * 1024;

/** The image-capable models a ChatGPT subscription offers, newest first. */
export const OPENAI_CODEX_IMAGE_MODELS = [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }] as const;

function resolveCodexResponsesUrl(baseUrl: string): string {
  const normalized = mediaBaseUrl(baseUrl);
  if (normalized.endsWith("/codex/responses")) return normalized;
  if (normalized.endsWith("/codex")) return `${normalized}/responses`;
  return `${normalized}/codex/responses`;
}

function imageResultFromItem(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as Record<string, unknown>;
  if (record.type !== "image_generation_call") return undefined;
  const data = record.result;
  return typeof data === "string" && data.length > 0 ? data : undefined;
}

function extractImageResult(payload: unknown): {
  image?: string;
  rateLimit?: boolean;
  failed?: boolean;
} {
  if (!payload || typeof payload !== "object") return {};
  const event = payload as Record<string, unknown>;
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "error" || type === "response.failed") {
    const err =
      (event.error && typeof event.error === "object"
        ? (event.error as Record<string, unknown>)
        : undefined) ??
      (event.response &&
      typeof event.response === "object" &&
      (event.response as Record<string, unknown>).error &&
      typeof (event.response as Record<string, unknown>).error === "object"
        ? ((event.response as Record<string, unknown>).error as Record<string, unknown>)
        : undefined);
    const code =
      typeof err?.code === "string" ? err.code : typeof event.code === "string" ? event.code : "";
    return {
      failed: true,
      rateLimit: /usage_limit_reached|rate_limit_exceeded/i.test(code),
    };
  }
  if (type === "response.output_item.done") {
    const image = imageResultFromItem(event.item);
    if (image) return { image };
  }
  if (type === "response.completed" || type === "response.done") {
    const response = event.response;
    const output =
      response && typeof response === "object"
        ? (response as Record<string, unknown>).output
        : undefined;
    if (Array.isArray(output)) {
      for (const item of output) {
        const image = imageResultFromItem(item);
        if (image) return { image };
      }
    }
  }
  return {};
}

/**
 * Images through ChatGPT's Codex Responses API (`POST /codex/responses`) using the built-in
 * `image_generation` tool. Uses the member's ChatGPT subscription OAuth token.
 */
export class OpenAICodexMediaGenerationProvider implements MediaGenerationProvider {
  readonly id = "openai-codex";
  readonly capabilities = {
    images: true,
    video: false,
    offline: false,
    imageEdits: true,
  } as const;
  readonly prices = { imageMicros: 0, videoMicros: 0 } as const;
  readonly pricesListed = { image: true, video: false } as const;
  private readonly endpoint: string;

  constructor(
    private readonly options: {
      accessToken: string;
      accountId?: string;
      imageModel: string;
      baseUrl?: string;
      fetch?: typeof fetch;
    },
  ) {
    this.endpoint = resolveCodexResponsesUrl(options.baseUrl ?? DEFAULT_CODEX_BASE_URL);
    checkMediaModelId(options.imageModel);
  }

  async generateImage(
    input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    const parsed = mediaPromptSchema.safeParse({ prompt: input.prompt });
    if (!parsed.success) throw new MediaGenerationError("invalid_input");
    context.signal.throwIfAborted();
    const signal = deadlineSignal(IMAGE_DEADLINE_MS, context.signal);
    const residency = codexComputeResidency(this.options.accessToken);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.accessToken}`,
      "OpenAI-Beta": "responses=experimental",
      originator: "pi",
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      ...(this.options.accountId ? { "chatgpt-account-id": this.options.accountId } : {}),
      ...(residency ? { [CODEX_RESIDENCY_HEADER]: residency } : {}),
    };
    const userContent: Array<Record<string, unknown>> = [
      { type: "input_text", text: parsed.data.prompt },
      ...(input.images ?? []).map((image) => ({
        type: "input_image",
        image_url: imageDataUrl(image),
      })),
    ];
    let rawSse: string;
    try {
      const response = await (this.options.fetch ?? fetch)(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.options.imageModel,
          store: false,
          stream: true,
          input: [
            {
              role: "developer",
              content: [{ type: "input_text", text: CODEX_IMAGE_GENERATION_INSTRUCTIONS }],
            },
            {
              role: "user",
              content: userContent,
            },
          ],
          tools: [{ type: "image_generation" }],
          tool_choice: "auto",
        }),
        signal,
        redirect: "error",
      });
      if (!response.ok) {
        void bestEffort("cancel codex media response", response.body?.cancel());
        throw mediaHttpError(response.status);
      }
      rawSse = new TextDecoder().decode(await readBodyCapped(response, MAX_SSE_BYTES, signal));
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof MediaGenerationError) throw error;
      throw new MediaGenerationError(
        error instanceof ResponseTooLargeError ? "output_limit" : "provider_failure",
      );
    }
    let imageBase64: string | undefined;
    let streamError: MediaGenerationError | undefined;
    const parser = createParser({
      onEvent(event) {
        if (!event.data || event.data === "[DONE]") return;
        let payload: unknown;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }
        const extracted = extractImageResult(payload);
        if (extracted.image) imageBase64 = extracted.image;
        if (extracted.failed) {
          streamError = new MediaGenerationError(
            extracted.rateLimit ? "rate_limit" : "provider_failure",
          );
        }
      },
    });
    parser.feed(rawSse);
    if (streamError) throw streamError;
    if (!imageBase64) throw new MediaGenerationError("provider_failure");
    return decodeGeneratedImage(imageBase64, 0);
  }

  async generateVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }

  async pollVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }
}
