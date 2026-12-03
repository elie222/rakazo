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
import { detectImageMimeType } from "../../../media/image-mime-type.js";
import { checkMediaModelId, mediaBaseUrl, mediaHttpError } from "../../../media/images-api.js";
import {
  GENERATED_IMAGE_MIME_TYPES,
  mediaPromptSchema,
  UNKNOWN_MODEL_PRICES,
  validateGeneratedMedia,
} from "../../../media/media-generation-provider.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";

const API = "https://chatgpt.com/backend-api/codex";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const IMAGE_DEADLINE_MS = 180_000;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
/** Allow space for SSE framing plus one base64-encoded image up to the attachment ceiling. */
const MAX_SSE_BYTES = Math.ceil(ATTACHMENT_MAX_BASE64_LENGTH * (1 + 4 / 64)) + 256 * 1024;
const IMAGE_INSTRUCTIONS =
  "You are an image generator. Always invoke the image_generation tool to create the requested image.";

/** The ChatGPT / Codex image models a subscription sign-in offers, newest first. */
export const OPENAI_CODEX_IMAGE_MODELS = [
  { id: "gpt-6.1-sol", label: "ChatGPT Image (GPT-6.1)" },
] as const;

function extractChatGptAccountId(token: string): string {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) throw new MediaGenerationError("authentication");
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const auth = payload[JWT_CLAIM_PATH];
    const accountId =
      auth && typeof auth === "object"
        ? (auth as Record<string, unknown>).chatgpt_account_id
        : undefined;
    if (typeof accountId !== "string" || !accountId.trim()) {
      throw new MediaGenerationError("authentication");
    }
    return accountId;
  } catch (error) {
    if (error instanceof MediaGenerationError) throw error;
    throw new MediaGenerationError("authentication");
  }
}

function decodeBase64Image(raw: string): Uint8Array {
  const encoded = raw.replace(/\s/g, "");
  if (encoded.length > ATTACHMENT_MAX_BASE64_LENGTH) throw new MediaGenerationError("output_limit");
  if (!encoded || encoded.length % 4 || !BASE64_PATTERN.test(encoded)) {
    throw new MediaGenerationError("provider_failure");
  }
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

function parseCodexImageFromSse(sseText: string): Uint8Array {
  let resultBase64: string | undefined;
  let failureCode: MediaGenerationError["code"] | undefined;
  for (const frame of sseText.split(/\r?\n\r?\n/)) {
    const dataLines = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (!dataLines.length) continue;
    const raw = dataLines.join("\n").trim();
    if (!raw || raw === "[DONE]") continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const item = event.item as Record<string, unknown> | undefined;
    if (
      item?.type === "image_generation_call" &&
      typeof item.result === "string" &&
      item.result.length > 0
    ) {
      resultBase64 = item.result;
    }
    if (event.type === "response.failed" || event.type === "error") {
      const text = JSON.stringify(event);
      failureCode = /rate_limit|usage_limit|quota|too_many_requests/i.test(text)
        ? "rate_limit"
        : /unauthorized|authentication|invalid_token|forbidden/i.test(text)
          ? "authentication"
          : "provider_failure";
    }
  }
  if (resultBase64) return decodeBase64Image(resultBase64);
  throw new MediaGenerationError(failureCode ?? "provider_failure");
}

/**
 * Image generation through a connected ChatGPT / Codex subscription (`POST /responses` with the
 * server-side `image_generation` tool), returning the generated image directly without an API key.
 */
export class OpenAICodexMediaGenerationProvider implements MediaGenerationProvider {
  readonly id = "openai-codex";
  readonly capabilities = { images: true, video: false, offline: false };
  readonly prices = { imageMicros: UNKNOWN_MODEL_PRICES.imageMicros, videoMicros: 0 };
  private readonly endpoint: string;

  constructor(
    private readonly options: {
      apiKey: string;
      imageModel: string;
      baseUrl?: string;
      fetch?: typeof fetch;
    },
  ) {
    this.endpoint = `${mediaBaseUrl(options.baseUrl ?? API)}/responses`;
    checkMediaModelId(options.imageModel);
  }

  async generateImage(
    input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    const parsed = mediaPromptSchema.safeParse(input);
    if (!parsed.success) throw new MediaGenerationError("invalid_input");
    context.signal.throwIfAborted();
    const accountId = extractChatGptAccountId(this.options.apiKey);
    const signal = deadlineSignal(IMAGE_DEADLINE_MS, context.signal);
    let sseText: string;
    try {
      const response = await (this.options.fetch ?? fetch)(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          "chatgpt-account-id": accountId,
          "OpenAI-Beta": "responses=experimental",
          originator: "pi",
          Accept: "text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.options.imageModel,
          instructions: IMAGE_INSTRUCTIONS,
          store: false,
          stream: true,
          tools: [{ type: "image_generation" }],
          input: [{ role: "user", content: [{ type: "input_text", text: parsed.data.prompt }] }],
        }),
        signal,
        redirect: "error",
      });
      if (!response.ok) {
        void bestEffort("cancel codex media response", response.body?.cancel());
        throw mediaHttpError(response.status);
      }
      sseText = new TextDecoder().decode(await readBodyCapped(response, MAX_SSE_BYTES, signal));
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof MediaGenerationError) throw error;
      throw new MediaGenerationError(
        error instanceof ResponseTooLargeError ? "output_limit" : "provider_failure",
      );
    }
    const bytes = parseCodexImageFromSse(sseText);
    const mimeType = detectImageMimeType(bytes);
    if (!mimeType || !GENERATED_IMAGE_MIME_TYPES.has(mimeType)) {
      throw new MediaGenerationError("provider_failure");
    }
    const output = { bytes, mimeType } as GeneratedMedia;
    validateGeneratedMedia(output, "image");
    return output;
  }

  async generateVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }

  async pollVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }
}
