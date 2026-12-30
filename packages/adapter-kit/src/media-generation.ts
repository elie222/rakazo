import type { AdapterContext } from "./types.js";

/** A picture handed to the model to start from. */
export type MediaSourceImage = { bytes: Uint8Array; mimeType: string };
export type MediaGenerationInput = {
  prompt: string;
  durationSeconds?: number;
  /** Pictures to edit (first is the target), or one reference for a video. */
  images?: readonly MediaSourceImage[];
};
export type GeneratedMedia = {
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "video/mp4";
  /** What the provider reported this generation cost, in micro-dollars, when it reports one. */
  costMicros?: number;
};
export type MediaVideoJob =
  | { id: string; status: "queued" | "running"; progress?: number }
  | { id: string; status: "completed"; output: GeneratedMedia }
  | { id: string; status: "failed" };
export interface MediaGenerationProvider {
  readonly id: string;
  readonly capabilities: {
    images: boolean;
    video: boolean;
    offline: boolean;
    /** Takes `images` to edit as well as a prompt. */
    imageEdits?: boolean;
    /** Takes one picture in `images` when submitting a video. */
    videoImageReference?: boolean;
  };
  /**
   * The most one image and one video clip, as this provider requests them, cost in micro-dollars.
   * Checked against the organization's media balance before submitting, and charged when the
   * provider does not report the actual cost.
   */
  readonly prices: { imageMicros: number; videoMicros: number };
  /** Which of `prices` are the model's published price; the others stand in for a model it does not list. */
  readonly pricesListed?: { image: boolean; video: boolean };
  /** Whether the configured image model takes pictures in; absent means it is tried. */
  acceptsImageEdits?(): Promise<boolean>;
  generateImage(input: MediaGenerationInput, context: AdapterContext): Promise<GeneratedMedia>;
  /** Supported clip lengths in seconds for the configured video model, when known. */
  videoDurations?(): Promise<readonly number[] | undefined>;
  /** Estimate in micros for the requested or default length, or undefined if unsupported. */
  quoteVideo?(seconds?: number): Promise<number | undefined>;
  generateVideo(input: MediaGenerationInput, context: AdapterContext): Promise<MediaVideoJob>;
  pollVideo(id: string, context: AdapterContext): Promise<MediaVideoJob>;
}
export type MediaGenerationErrorCode =
  | "invalid_input"
  | "unsupported"
  | "authentication"
  | "rate_limit"
  | "provider_failure"
  | "output_limit";
export class MediaGenerationError extends Error {
  constructor(
    public readonly code: MediaGenerationErrorCode,
    public readonly diagnostic?:
      | `http_${number}`
      | "timeout"
      | "network"
      | "invalid_json"
      | "invalid_response"
      | "download"
      | "invalid_image"
      | "invalid_base64",
  ) {
    super(`Media generation: ${code}`);
    this.name = "MediaGenerationError";
  }
}
