import {
  ModelSettingsSchema,
  modelOutputLeavesInputRoom,
  ThinkingLevelSchema,
} from "@rakazo/contracts";
import * as z from "zod";
import { INVALID, parseReasoningEfforts, parseSupportsImages } from "./codex-model-fields.js";

const modelName = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u);
const costRate = z.number().finite().nonnegative();
const ListedModelCostSchema = z.object({
  input: costRate,
  output: costRate,
  cacheRead: costRate,
  cacheWrite: costRate,
});
export const ListedModelDetailsSchema = ModelSettingsSchema.safeExtend({
  displayName: modelName.optional(),
  thinkingLevels: z.array(ThinkingLevelSchema).optional(),
  cost: ListedModelCostSchema.optional(),
});
export type ListedModelDetails = z.infer<typeof ListedModelDetailsSchema>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tokens(...values: unknown[]): number | undefined {
  return values.find(
    (value): value is number => typeof value === "number" && Number.isInteger(value) && value > 0,
  );
}

function supported(value: unknown): boolean | undefined {
  const flag = record(value)?.supported;
  return typeof flag === "boolean" ? flag : undefined;
}

function listed(values: unknown, name: string): boolean | undefined {
  return Array.isArray(values) ? values.includes(name) : undefined;
}

function objectList(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value
    .map(record)
    .filter((entry): entry is Record<string, unknown> => entry !== undefined);
  return entries.length === value.length ? entries : undefined;
}

function modality(entries: Record<string, unknown>[] | undefined, type: string) {
  return entries?.find((entry) => entry.type === type);
}

function tokenValue(value: unknown): number | undefined {
  const descriptor = record(value);
  return descriptor?.unit === "token" ? tokens(descriptor.value) : undefined;
}

function integerRangeMax(value: unknown): number | undefined {
  const max = record(value)?.max;
  return typeof max === "number" && Number.isInteger(max) && max >= 0 ? max : undefined;
}

function enumStrings(value: unknown): string[] | undefined {
  const values = record(value)?.values;
  if (!Array.isArray(values)) return undefined;
  return values.every((entry) => typeof entry === "string") ? (values as string[]) : undefined;
}

function declaredParameterSupport(value: unknown): boolean | undefined {
  const parameter = record(value);
  if (!parameter) return undefined;
  const values = enumStrings(parameter);
  if (values) return values.length > 0;
  return true;
}

function modalityThinkingLevels(
  parameters: Record<string, unknown> | undefined,
): ListedModelDetails["thinkingLevels"] {
  if (!parameters) return undefined;
  for (const name of ["reasoning_effort", "reasoning"]) {
    const values = enumStrings(parameters[name]);
    if (!values) continue;
    if (values.length === 0) return [];
    const levels = ThinkingLevelSchema.options.filter(
      (level) => values.includes(level) || (level === "off" && values.includes("none")),
    );
    if (levels.length > 0) return [...levels];
  }
  return undefined;
}

/** Reads the nested modality documents Relace and OpenRouter provider feeds publish. */
function modalityModelDetails(model: Record<string, unknown>): {
  contextWindow?: number;
  maxTokens?: number;
  images?: boolean;
  maxImagesPerPrompt?: number;
  reasoning?: boolean;
  thinkingLevels: ListedModelDetails["thinkingLevels"];
} {
  const inputs = objectList(model.input_modalities);
  const outputs = objectList(model.output_modalities);
  if (!inputs && !outputs) return { thinkingLevels: undefined };
  const textInput = modality(inputs, "text");
  const textOutput = modality(outputs, "text");
  const imageInput = modality(inputs, "image");
  const inputConstraints = record(textInput?.supported_inputs);
  const imageConstraints = record(imageInput?.supported_inputs);
  const outputParameters = record(textOutput?.supported_parameters);
  const imageReferences = integerRangeMax(imageConstraints?.references);
  const imageSources = enumStrings(imageConstraints?.sources);
  const images = !inputs
    ? undefined
    : imageInput !== undefined &&
      (imageSources === undefined || imageSources.includes("base64")) &&
      imageReferences !== 0;
  const reasoning = !outputParameters
    ? undefined
    : declaredParameterSupport(outputParameters.reasoning) === true ||
      declaredParameterSupport(outputParameters.reasoning_effort) === true;
  return {
    contextWindow: tokenValue(inputConstraints?.max_context_length),
    maxTokens: tokenValue(textOutput?.max_length) ?? integerRangeMax(outputParameters?.max_tokens),
    images,
    maxImagesPerPrompt:
      images === true && imageReferences !== undefined && imageReferences > 0
        ? imageReferences
        : undefined,
    reasoning,
    thinkingLevels: modalityThinkingLevels(outputParameters),
  };
}

/**
 * Reads the fields model lists commonly carry: the capabilities and token limits of the
 * Anthropic-style list, and the modalities and efforts of OpenRouter and Codex lists. Limits
 * out of range are left out, so the model falls back to its defaults for them.
 */
export function listedModelDetails(
  entry: unknown,
  containsSecret?: (name: string) => boolean,
): ListedModelDetails {
  const model = record(entry);
  if (!model) return {};
  const capabilities = record(model.capabilities);
  const modalityDetails = modalityModelDetails(model);
  const images = parseSupportsImages(model.input_modalities);
  const efforts = parseReasoningEfforts(model.supported_reasoning_levels);
  const levels =
    efforts === INVALID || !Array.isArray(model.supported_reasoning_levels)
      ? (modalityDetails.thinkingLevels ?? undefined)
      : ThinkingLevelSchema.options.filter(
          (level) => efforts.includes(level) || (level === "off" && efforts.includes("none")),
        );
  const canThink = levels?.some((level) => level !== "off");
  const reasoning =
    supported(capabilities?.thinking) ??
    listed(model.supported_parameters, "reasoning") ??
    modalityDetails.reasoning ??
    canThink;
  const details: ListedModelDetails = {
    contextWindow: tokens(
      model.max_input_tokens,
      model.context_length,
      model.context_window,
      modalityDetails.contextWindow,
    ),
    maxTokens: tokens(
      model.max_tokens,
      model.max_output_tokens,
      model.max_completion_tokens,
      record(model.top_provider)?.max_completion_tokens,
      modalityDetails.maxTokens,
    ),
    images:
      supported(capabilities?.image_input) ??
      listed(record(model.architecture)?.input_modalities, "image") ??
      (images === INVALID ? undefined : images) ??
      modalityDetails.images,
    maxImagesPerPrompt: modalityDetails.maxImagesPerPrompt,
    reasoning,
  };
  // An output limit that leaves no room for input says nothing reliable; the window still does.
  if (!modelOutputLeavesInputRoom(details.maxTokens, details.contextWindow))
    details.maxTokens = undefined;
  const parsed = ModelSettingsSchema.safeParse(details);
  const displayName = [model.display_name, model.name]
    .map((value) => modelName.safeParse(value).data)
    .find((name) => name && !containsSecret?.(name));
  return listedDetails({
    ...(parsed.success ? parsed.data : { images: details.images, reasoning: details.reasoning }),
    displayName,
    thinkingLevels: canThink === false ? [] : levels,
    cost: listedModelPricing(model),
  });
}

/** Token prices in USD per 1M tokens, matching pi-ai's `Model["cost"]`. */
export type ListedModelPricing = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

function usdPerMillion(value: unknown): number | undefined {
  const bucket = record(value);
  const usd = record(bucket?.price)?.USD;
  const units = bucket?.units;
  if (
    typeof usd !== "number" ||
    !Number.isFinite(usd) ||
    usd < 0 ||
    typeof units !== "number" ||
    !Number.isFinite(units) ||
    units <= 0
  )
    return undefined;
  return perTokenToPerMillion(usd / units);
}

function perTokenToPerMillion(value: unknown): number | undefined {
  const num = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof num !== "number" || num < 0) return undefined;
  const price = num * 1_000_000;
  return Number.isFinite(price) ? Number(price.toPrecision(12)) : undefined;
}

function pricingRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.map(record).filter((row): row is Record<string, unknown> => row !== undefined)
    : [];
}

function modalityTokenPrice(rows: Record<string, unknown>[], type: string): number | undefined {
  const row = rows.find(
    (row) => row.type === type && row.unit === "token" && row.condition === undefined,
  );
  return perTokenToPerMillion(row?.cost_usd);
}

function modalityCacheWritePrice(rows: Record<string, unknown>[]): number | undefined {
  const writes = rows.filter(
    (row) =>
      row.type === "cache_write" &&
      row.unit === "token" &&
      row.condition === undefined &&
      row.implicit !== true,
  );
  return perTokenToPerMillion(
    (writes.find((row) => row.ttl_seconds === undefined || row.ttl_seconds === 300) ?? writes[0])
      ?.cost_usd,
  );
}

/** Pricing from nested input/output modality rows, in USD per 1M tokens. */
function modalityModelPricing(model: Record<string, unknown>): ListedModelPricing | undefined {
  const input = modality(objectList(model.input_modalities), "text");
  const output = modality(objectList(model.output_modalities), "text");
  const inputRows = pricingRows(input?.pricing);
  const outputRows = pricingRows(output?.pricing);
  const inputPrice = modalityTokenPrice(inputRows, "prompt");
  const outputPrice = modalityTokenPrice(outputRows, "completion");
  if (inputPrice === undefined || inputPrice <= 0 || outputPrice === undefined) return undefined;
  return {
    input: inputPrice,
    output: outputPrice,
    cacheRead: modalityTokenPrice(inputRows, "cached_prompt") ?? 0,
    cacheWrite: modalityCacheWritePrice(inputRows) ?? 0,
  };
}

/**
 * Reads per-1M-token USD pricing from standard `/v1/models` entries:
 * - Concentrate-style `providers.<slug>.pricing[].tokens.{input,output,cache}`
 * - OpenRouter-style `pricing.{prompt,completion,input_cache_read,input_cache_write}`
 * - Relace/OpenRouter-provider-style modality `pricing[]` rows
 */
export function listedModelPricing(
  entry: unknown,
  preferredProvider?: string,
): ListedModelPricing | undefined {
  const model = record(entry);
  if (!model) return undefined;
  const providers = record(model.providers);
  if (providers) {
    const candidates =
      preferredProvider && preferredProvider in providers
        ? [providers[preferredProvider]]
        : Object.values(providers);
    for (const provider of candidates) {
      const tiers = Array.isArray(record(provider)?.pricing)
        ? (record(provider)!.pricing as unknown[])
        : [];
      const tier = record(tiers.find((item) => !record(item)?.condition) ?? tiers[0]);
      const tokens = record(tier?.tokens);
      const input = usdPerMillion(tokens?.input);
      const output = usdPerMillion(tokens?.output);
      if (input !== undefined && input > 0 && output !== undefined) {
        const cache = record(tokens?.cache);
        const write = record(cache?.write);
        return {
          input,
          output,
          cacheRead: usdPerMillion(cache?.read) ?? 0,
          cacheWrite:
            usdPerMillion(write?.ephemeral_5m_input_tokens) ??
            usdPerMillion(write?.ephemeral_1h_input_tokens) ??
            usdPerMillion(cache?.write) ??
            0,
        };
      }
    }
  }
  const pricing = record(model.pricing);
  if (pricing) {
    const input = perTokenToPerMillion(pricing.prompt);
    const output = perTokenToPerMillion(pricing.completion);
    if (input !== undefined && input > 0 && output !== undefined) {
      return {
        input,
        output,
        cacheRead: perTokenToPerMillion(pricing.input_cache_read) ?? 0,
        cacheWrite: perTokenToPerMillion(pricing.input_cache_write) ?? 0,
      };
    }
  }
  return modalityModelPricing(model);
}

/** The fields a model list can describe, without the ones it left out. */
export function listedDetails({
  displayName,
  contextWindow,
  maxTokens,
  images,
  maxImagesPerPrompt,
  reasoning,
  thinkingLevels,
  cost,
}: ListedModelDetails): ListedModelDetails {
  return Object.fromEntries(
    Object.entries({
      displayName,
      contextWindow,
      maxTokens,
      images,
      maxImagesPerPrompt,
      reasoning,
      thinkingLevels,
      cost,
    }).filter(([, value]) => value !== undefined),
  );
}
