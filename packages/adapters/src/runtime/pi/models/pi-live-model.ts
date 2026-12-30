import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import { decisionModel } from "../../../approvals/decision-models.js";
import { REASONING_MODEL_MAX_TOKENS } from "../pi-runtime-limits.js";

/** Models endpoints often mix chat models with tools, batch, voice, guard, and media endpoints. */
export function isChatModelId(id: string): boolean {
  return (
    /^[\x21-\x7e]{1,1024}$/.test(id) &&
    !/(?:[:/-])batch$/i.test(id) &&
    !/(embed|(?:^|[-/_])tts(?:[-/_]|$)|prompt[-_]guard|llama[-_]guard|safeguard|\borpheus\b|whisper|transcrib|audio|\bvoice\b|voxtral|realtime|dall-e|gpt-image|imagen|nano-banana|moderation|rerank|stable-diffusion|\bflux\b|image|text-to-speech|speech-to-text|\bsora\b|\bveo\b|video|\bocr\b|davinci|babbage|turbo-instruct|computer-use)/i.test(
      id,
    )
  );
}

/**
 * The account catalog's image answer replaces whatever modalities were guessed.
 * An absent answer leaves them alone, including the text-only cross-family fallback.
 */
export function withLiveImageInput(
  model: Model<Api>,
  supportsImages: boolean | undefined,
): Model<Api> {
  if (supportsImages === undefined) return model;
  const input: Model<Api>["input"] = supportsImages ? ["text", "image"] : ["text"];
  if (
    model.input.length === input.length &&
    input.every((modality, index) => model.input[index] === modality)
  ) {
    return model;
  }
  return { ...model, input };
}

/** A model the catalog does not list runs with the image input and thinking saved for it. */
export function withModelCapabilities(
  model: Model<Api>,
  settings: { acceptsImages?: boolean; reasoning?: boolean },
): Model<Api> {
  const withImages = withLiveImageInput(model, settings.acceptsImages);
  if (settings.reasoning === undefined || settings.reasoning === withImages.reasoning)
    return withImages;
  return { ...withImages, reasoning: settings.reasoning };
}

/**
 * A deterministic fallback shared by listing and execution; never changes provider or host.
 * `sameFamily` is true only for a date/alias variant whose limits came from a matching card.
 */
export function resolveLiveModelSibling(
  models: Models,
  provider: string,
  id: string,
): { model: Model<Api>; sameFamily: boolean } | undefined {
  if (!isChatModelId(id) || decisionModel(provider, id)) return undefined;
  const siblings =
    models
      .getProvider?.(provider)
      ?.getModels()
      .filter((model) =>
        ["openai-completions", "openai-responses", "openai-codex-responses"].includes(model.api),
      ) ?? [];
  const urls = new Set(siblings.map((model) => model.baseUrl));
  if (urls.size !== 1 || siblings.length === 0) return undefined;
  const url = new URL(siblings[0]!.baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || /[{}]/.test(url.href))
    return undefined;
  const prefixLength = (other: string) => {
    let n = 0;
    while (n < id.length && id[n] === other[n]) n++;
    return n;
  };
  const sibling = [...siblings].sort((a, b) => prefixLength(b.id) - prefixLength(a.id))[0]!;
  // Only a date/alias variant proves the same family and its capabilities.
  const family = (value: string) => value.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{4,8}|latest)$/, "");
  const sameFamily = family(id) === family(sibling.id);
  return {
    sameFamily,
    model: {
      ...sibling,
      // A similar model name cannot establish a price. Keep any provider-reported cost.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      id,
      name: id,
      reasoning: sameFamily && sibling.reasoning,
      input: sameFamily ? [...sibling.input] : ["text"],
      // An unrelated sibling's limits say nothing about this model's.
      contextWindow: sameFamily ? sibling.contextWindow : DEFAULT_MODEL_CONTEXT_WINDOW,
      maxTokens: sameFamily
        ? sibling.maxTokens
        : Math.min(sibling.maxTokens, REASONING_MODEL_MAX_TOKENS),
    },
  };
}

/** A deterministic fallback shared by listing and execution; never changes provider or host. */
export function liveModelSibling(
  models: Models,
  provider: string,
  id: string,
): Model<Api> | undefined {
  return resolveLiveModelSibling(models, provider, id)?.model;
}
