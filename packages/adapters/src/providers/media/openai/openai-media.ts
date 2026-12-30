import type {
  AdapterContext,
  GeneratedMedia,
  MediaGenerationInput,
  MediaGenerationProvider,
  MediaVideoJob,
} from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import {
  checkMediaModelId,
  imageDataUrl,
  mediaBaseUrl,
  requestImagesApiImage,
} from "../../../media/images-api.js";
import { UNKNOWN_MODEL_PRICES } from "../../../media/media-generation-provider.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";

const API = "https://api.openai.com/v1";
/**
 * Per model: the most one image costs at the auto size and quality this adapter requests (high
 * quality, the dearer of square and landscape), and the token rates its usage is billed at, all in
 * micro-dollars. Models without token usage are charged their image price.
 */
const MODELS = new Map<
  string,
  { imageMicros: number; textToken?: number; imageToken?: number; outputToken?: number }
>([
  ["gpt-image-2", { imageMicros: 211_000, textToken: 5, imageToken: 8, outputToken: 30 }],
  ["gpt-image-1", { imageMicros: 250_000, textToken: 5, imageToken: 10, outputToken: 40 }],
  ["gpt-image-1-mini", { imageMicros: 52_000, textToken: 2, imageToken: 2.5, outputToken: 8 }],
  ["dall-e-3", { imageMicros: 40_000 }],
  ["dall-e-2", { imageMicros: 20_000 }],
]);

/** The image models a key's picker offers, newest first. */
export const OPENAI_IMAGE_MODELS = [
  { id: "gpt-image-2", label: "GPT Image 2" },
  { id: "gpt-image-1", label: "GPT Image 1" },
  { id: "gpt-image-1-mini", label: "GPT Image 1 Mini" },
] as const;

/**
 * The Images API (`POST /images/generations`, and `POST /images/edits` for pictures to edit).
 * Servers that speak the same API work through the base URL. It has no video.
 */
export class OpenAIMediaGenerationProvider implements MediaGenerationProvider {
  readonly id;
  readonly capabilities;
  readonly prices;
  readonly pricesListed;
  private readonly rates;
  private readonly baseUrl: string;
  constructor(
    private readonly options: {
      apiKey: string;
      imageModel: string;
      baseUrl?: string;
      gatewayFetch?: typeof fetch;
      fetch?: typeof fetch;
      resolveHostname?: ResolveHostname;
    },
  ) {
    this.id = options.gatewayFetch ? "openai-compatible" : "openai";
    this.baseUrl = mediaBaseUrl(options.baseUrl ?? API);
    if (!options.gatewayFetch) checkMediaModelId(options.imageModel);
    // DALL·E edits only take uploaded files, not the JSON this adapter sends.
    this.capabilities = {
      images: true,
      video: false,
      offline: false,
      imageEdits: Boolean(options.gatewayFetch) || !options.imageModel.startsWith("dall-e"),
    };
    // An alias on someone else's server says nothing about the price it charges.
    this.rates = options.gatewayFetch ? undefined : MODELS.get(options.imageModel);
    this.prices = {
      imageMicros: this.rates?.imageMicros ?? UNKNOWN_MODEL_PRICES.imageMicros,
      videoMicros: 0,
    };
    this.pricesListed = { image: Boolean(this.rates), video: false };
  }
  generateImage(input: MediaGenerationInput, context: AdapterContext): Promise<GeneratedMedia> {
    const images = input.images ?? [];
    if (images.length && !this.capabilities.imageEdits)
      return Promise.reject(new MediaGenerationError("unsupported"));
    return requestImagesApiImage(
      {
        ...this.options,
        endpoint: `${this.baseUrl}/images/${images.length ? "edits" : "generations"}`,
        model: this.options.imageModel,
        prompt: input.prompt,
        ...(images.length
          ? { extraBody: { images: images.map((image) => ({ image_url: imageDataUrl(image) })) } }
          : {}),
        costMicros: (usage) => {
          const rates = this.rates;
          const imageTokens = usage.input_tokens_details?.image_tokens;
          // A partial or inconsistent count would misprice the picture, so it is then charged at
          // its saved price.
          if (
            !rates?.outputToken ||
            usage.input_tokens === undefined ||
            usage.output_tokens === undefined ||
            // Pictures sent always count, so none counted is a count left out.
            (images.length && !imageTokens) ||
            (imageTokens ?? 0) > usage.input_tokens
          )
            return undefined;
          return Math.round(
            (usage.input_tokens - (imageTokens ?? 0)) * (rates.textToken ?? 0) +
              (imageTokens ?? 0) * (rates.imageToken ?? 0) +
              usage.output_tokens * rates.outputToken,
          );
        },
      },
      context,
    );
  }
  async generateVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }
  async pollVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }
}
