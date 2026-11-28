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
  mediaBaseUrl,
  requestImagesApiImage,
} from "../../../media/images-api.js";
import { UNKNOWN_MODEL_PRICES } from "../../../media/media-generation-provider.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";

const API = "https://api.x.ai/v1";

/** The xAI image models a connection's picker offers, newest first. */
export const XAI_IMAGE_MODELS = [
  { id: "grok-imagine-image-2.0", label: "Grok Imagine Image 2.0" },
] as const;

/**
 * Image generation through xAI (`POST /v1/images/generations`). The bearer is either an xAI API
 * key or the access token of a SuperGrok / X Premium sign-in; both target the same endpoint.
 */
export class XaiMediaGenerationProvider implements MediaGenerationProvider {
  readonly id = "xai";
  readonly capabilities = { images: true, video: false, offline: false };
  readonly prices = { imageMicros: UNKNOWN_MODEL_PRICES.imageMicros, videoMicros: 0 };
  private readonly endpoint: string;

  constructor(
    private readonly options: {
      apiKey: string;
      imageModel: string;
      baseUrl?: string;
      fetch?: typeof fetch;
      resolveHostname?: ResolveHostname;
    },
  ) {
    this.endpoint = `${mediaBaseUrl(options.baseUrl ?? API)}/images/generations`;
    checkMediaModelId(options.imageModel);
  }

  generateImage(input: MediaGenerationInput, context: AdapterContext): Promise<GeneratedMedia> {
    return requestImagesApiImage(
      {
        ...this.options,
        endpoint: this.endpoint,
        model: this.options.imageModel,
        extraBody: { response_format: "b64_json" },
        ...input,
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
