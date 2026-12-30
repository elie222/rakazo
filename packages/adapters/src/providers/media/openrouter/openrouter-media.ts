import type {
  AdapterContext,
  GeneratedMedia,
  MediaGenerationInput,
  MediaGenerationProvider,
  MediaVideoJob,
} from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import {
  checkMediaModelId,
  imageDataUrl,
  mediaBaseUrl,
  requestImagesApiImage,
} from "../../../media/images-api.js";
import { UNKNOWN_MODEL_PRICES } from "../../../media/media-generation-provider.js";
import { VideosApi } from "../../../media/videos-api.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";
import { openRouterMediaCatalog, VIDEO_SECONDS } from "./openrouter-media-models.js";

const API = "https://openrouter.ai/api/v1";
/**
 * Per model, the most one image (auto size and quality) or one four-second video with its default
 * audio costs, from OpenRouter's published prices, in micro-dollars. Each response reports what
 * the generation actually cost, and that is what is charged.
 */
const IMAGE_MICROS = new Map([
  ["openai/gpt-image-2", 211_000],
  ["openai/gpt-image-1", 250_000],
  ["openai/gpt-image-1-mini", 52_000],
  ["google/gemini-2.5-flash-image", 40_000],
]);
const VIDEO_MICROS = new Map([
  ["meta/muse-video-2", 320_000],
  ["google/veo-3.1-lite", 320_000],
  ["google/veo-3.1-fast", 480_000],
  ["google/veo-3.1", 1_600_000],
]);
const usageCost = z.object({ usage: z.object({ cost: z.number().nonnegative() }) });
const costMicros = (cost: number) => Math.round(cost * 1_000_000);

/**
 * Images through `POST /images` (the Images API shape, with any pictures to edit as its input
 * references) and videos through the
 * asynchronous `POST /videos` job API, downloaded from the job's own content endpoint.
 */
export class OpenRouterMediaGenerationProvider implements MediaGenerationProvider {
  readonly id = "openrouter";
  readonly capabilities;
  readonly prices;
  readonly pricesListed;
  private readonly baseUrl: string;
  private readonly videos: VideosApi;
  constructor(
    private readonly options: {
      apiKey: string;
      imageModel?: string;
      videoModel?: string;
      /** Route only to endpoints that keep no prompts, as the connection asks. */
      zeroDataRetention?: boolean;
      baseUrl?: string;
      fetch?: typeof fetch;
      resolveHostname?: ResolveHostname;
    },
  ) {
    this.baseUrl = mediaBaseUrl(options.baseUrl ?? API);
    this.videos = new VideosApi({
      baseUrl: this.baseUrl,
      apiKey: options.apiKey,
      fetch: options.fetch ?? fetch,
      contentQuery: "?index=0",
      costMicros: (body) => {
        const cost = usageCost.safeParse(body);
        return cost.success ? costMicros(cost.data.usage.cost) : undefined;
      },
    });
    for (const model of [options.imageModel, options.videoModel])
      if (model) checkMediaModelId(model);
    this.capabilities = {
      images: Boolean(options.imageModel),
      video: Boolean(options.videoModel),
      offline: false,
      imageEdits: Boolean(options.imageModel),
    };
    this.prices = {
      imageMicros: IMAGE_MICROS.get(options.imageModel ?? "") ?? UNKNOWN_MODEL_PRICES.imageMicros,
      videoMicros: VIDEO_MICROS.get(options.videoModel ?? "") ?? UNKNOWN_MODEL_PRICES.videoMicros,
    };
    this.pricesListed = {
      image: IMAGE_MICROS.has(options.imageModel ?? ""),
      video: VIDEO_MICROS.has(options.videoModel ?? ""),
    };
  }
  /**
   * A model whose public listing says it takes no picture in cannot edit one; an unlisted one is
   * tried, and so is any model on a custom server, which the public listing does not describe.
   */
  async acceptsImageEdits(): Promise<boolean> {
    const model = this.options.imageModel;
    if (!model) return false;
    if (this.options.baseUrl) return true;
    const listed = await bestEffort(
      "read the image model catalog",
      openRouterMediaCatalog("images", this.options.fetch),
    );
    return listed?.find((entry) => entry.id === model)?.acceptsImages !== false;
  }
  generateImage(input: MediaGenerationInput, context: AdapterContext): Promise<GeneratedMedia> {
    const model = this.options.imageModel;
    if (!model) return Promise.reject(new MediaGenerationError("unsupported"));
    return requestImagesApiImage(
      {
        ...this.options,
        endpoint: `${this.baseUrl}/images`,
        model,
        prompt: input.prompt,
        extraBody: {
          ...this.routing(),
          ...(input.images?.length
            ? {
                input_references: input.images.map((image) => ({
                  type: "image_url",
                  image_url: { url: imageDataUrl(image) },
                })),
              }
            : {}),
        },
        costMicros: (usage) => (usage.cost === undefined ? undefined : costMicros(usage.cost)),
      },
      context,
    );
  }
  async videoDurations(): Promise<readonly number[] | undefined> {
    if (this.options.baseUrl) return undefined;
    const listed = await bestEffort(
      "read the video model catalog",
      openRouterMediaCatalog("video", this.options.fetch),
    );
    return listed?.find((entry) => entry.id === this.options.videoModel)?.durations;
  }
  async quoteVideo(seconds = VIDEO_SECONDS) {
    const durations = await this.videoDurations();
    if (durations && !durations.includes(seconds)) return undefined;
    return Math.ceil((this.prices.videoMicros * seconds) / VIDEO_SECONDS);
  }
  async generateVideo(
    input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<MediaVideoJob> {
    const model = this.options.videoModel;
    if (!model) throw new MediaGenerationError("unsupported");
    return this.videos.submit(input, context, {
      ...this.routing(),
      model,
      duration: input.durationSeconds ?? VIDEO_SECONDS,
    });
  }
  pollVideo(id: string, context: AdapterContext): Promise<MediaVideoJob> {
    return this.videos.poll(id, context);
  }
  private routing() {
    return this.options.zeroDataRetention ? { provider: { zdr: true } } : {};
  }
}
