import type { AdapterContext, GeneratedMedia, MediaSourceImage } from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { deadlineSignal, ResponseTooLargeError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { ResolveHostname } from "../web/web-ssrf.js";
import { fetchSafeWebBytes, readBodyCapped } from "../web/web-ssrf.js";
import { detectImageMimeType } from "./image-mime-type.js";
import {
  GENERATED_IMAGE_MAX_BASE64_LENGTH,
  GENERATED_IMAGE_MAX_BYTES,
  GENERATED_IMAGE_MIME_TYPES,
  mediaHttpError,
  mediaPromptSchema,
  validateGeneratedMedia,
} from "./media-generation-provider.js";

const IMAGE_DEADLINE_MS = 180_000;
/**
 * One base64 image at the generated-image limit, allowing a CRLF after every 64 characters (servers
 * wrap lines and JSON escapes each break to four bytes; the decoded size is the real limit), plus room for the JSON around it.
 */
const MAX_RESPONSE_BYTES = Math.ceil(GENERATED_IMAGE_MAX_BASE64_LENGTH * (1 + 4 / 64)) + 64 * 1024;
const MODEL_ID_PATTERN = /^[\w.:/@+-]{1,200}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 60_000;
const imagesResponse = z.object({
  data: z
    .array(
      z.union([z.object({ b64_json: z.string().min(1) }), z.object({ url: z.string().min(1) })]),
    )
    .min(1),
  usage: z
    .object({
      cost: z.number().nonnegative().optional(),
      input_tokens: z.number().int().nonnegative().optional(),
      input_tokens_details: z
        .object({ image_tokens: z.number().int().nonnegative().optional() })
        .optional(),
      output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional()
    .catch(undefined),
});
export type ImagesApiUsage = NonNullable<z.infer<typeof imagesResponse>["usage"]>;

/** The base URL without a trailing slash, refusing credentials, queries and fragments. */
export function mediaBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid media generation base URL");
  return url.href.replace(/\/$/, "");
}

/** A picture to edit as the data URL Images API style endpoints take. */
export function imageDataUrl(image: MediaSourceImage): string {
  return `data:${image.mimeType};base64,${Buffer.from(image.bytes).toString("base64")}`;
}

export const isMediaModelId = (model: string) => MODEL_ID_PATTERN.test(model);

export function checkMediaModelId(model: string) {
  if (!isMediaModelId(model)) throw new Error("Invalid media model id");
}

/**
 * One image from an Images API style endpoint: a JSON POST answered with `data[0]` holding the
 * image inline (`b64_json`) or as a link, which is downloaded like any untrusted output URL.
 */
export async function requestImagesApiImage(
  options: {
    endpoint: string;
    apiKey: string;
    model: string;
    prompt: string;
    /** Extra request fields the provider's own API takes, such as its routing preferences. */
    extraBody?: Record<string, unknown>;
    /** A connection's authenticated transport must never fetch a provider-supplied output URL. */
    gatewayFetch?: typeof fetch;
    fetch?: typeof fetch;
    resolveHostname?: ResolveHostname;
    /** What the response's usage says the image cost, in micro-dollars, if it says. */
    costMicros?: (usage: ImagesApiUsage) => number | undefined;
  },
  context: AdapterContext,
): Promise<GeneratedMedia> {
  const parsed = mediaPromptSchema.safeParse({ prompt: options.prompt });
  if (!parsed.success) throw new MediaGenerationError("invalid_input");
  context.signal.throwIfAborted();
  const signal = deadlineSignal(IMAGE_DEADLINE_MS, context.signal);
  let body: unknown;
  try {
    const response = await (options.gatewayFetch ?? options.fetch ?? fetch)(options.endpoint, {
      method: "POST",
      headers: {
        ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...options.extraBody,
        model: options.model,
        prompt: parsed.data.prompt,
        n: 1,
      }),
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      // Not awaited: a cancel that never settles must not hold the error back.
      void bestEffort("cancel media response", response.body?.cancel());
      throw mediaHttpError(response.status);
    }
    body = JSON.parse(
      new TextDecoder().decode(await readBodyCapped(response, MAX_RESPONSE_BYTES, signal)),
    );
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof MediaGenerationError) throw error;
    if (error instanceof ResponseTooLargeError) throw new MediaGenerationError("output_limit");
    throw new MediaGenerationError(
      "provider_failure",
      signal.aborted ? "timeout" : error instanceof SyntaxError ? "invalid_json" : "network",
    );
  }
  const result = imagesResponse.safeParse(body);
  if (!result.success) throw new MediaGenerationError("provider_failure", "invalid_response");
  const item = result.data.data[0]!;
  const bytes =
    "b64_json" in item
      ? decodeImage(item.b64_json)
      : await download(item.url, options, context, signal);
  // The format is read from the bytes: servers differ in what they return and how they label it.
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType || !GENERATED_IMAGE_MIME_TYPES.has(mimeType))
    throw new MediaGenerationError("provider_failure", "invalid_image");
  const usage = result.data.usage;
  const costMicros = usage && options.costMicros?.(usage);
  const output = {
    bytes,
    mimeType,
    ...(costMicros === undefined ? {} : { costMicros }),
  } as GeneratedMedia;
  validateGeneratedMedia(output, "image");
  return output;
}

async function download(
  url: string,
  options: { fetch?: typeof fetch; resolveHostname?: ResolveHostname },
  context: AdapterContext,
  signal: AbortSignal,
): Promise<Uint8Array> {
  try {
    // Output URLs are untrusted. Pin public DNS, reject private addresses and redirects;
    // no API credential is ever sent to the output host.
    const result = await fetchSafeWebBytes(url, {
      fetch: options.fetch,
      resolveHostname: options.resolveHostname,
      signal,
      maxBytes: GENERATED_IMAGE_MAX_BYTES,
      maxRedirects: 0,
      timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
    });
    return result.body;
  } catch (error) {
    context.signal.throwIfAborted();
    throw new MediaGenerationError(
      error instanceof ResponseTooLargeError ? "output_limit" : "provider_failure",
      "download",
    );
  }
}

/** Decodes a base64 image string, checks its bytes and format, and validates attachment limits. */
export function decodeGeneratedImage(raw: string, costMicros?: number): GeneratedMedia {
  const bytes = decodeImage(raw);
  // The format is read from the bytes: servers differ in what they return and how they label it.
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType || !GENERATED_IMAGE_MIME_TYPES.has(mimeType))
    throw new MediaGenerationError("provider_failure", "invalid_image");
  const output = {
    bytes,
    mimeType,
    ...(costMicros === undefined ? {} : { costMicros }),
  } as GeneratedMedia;
  validateGeneratedMedia(output, "image");
  return output;
}

function decodeImage(raw: string): Uint8Array {
  // Some servers wrap base64 lines.
  const encoded = raw.replace(/\s/g, "");
  if (encoded.length > GENERATED_IMAGE_MAX_BASE64_LENGTH)
    throw new MediaGenerationError("output_limit");
  // Buffer.from skips characters that are not base64, so damaged data would decode short.
  if (!encoded || encoded.length % 4 || !BASE64_PATTERN.test(encoded))
    throw new MediaGenerationError("provider_failure", "invalid_base64");
  return new Uint8Array(Buffer.from(encoded, "base64"));
}
