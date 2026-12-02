import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { expect, it } from "vitest";
import { usageHistoryBars, usageModelKey, usageModelLabels } from "./usage-model-labels.js";

it("indexes a large history while preserving matching distinct row and filter labels", () => {
  const models = Array.from({ length: 100_000 }, (_, index) => ({
    provider: "alpha",
    model: `model-${String(index).padStart(6, "0")}`,
  }));
  const catalog = models.map((model) => ({
    provider: model.provider,
    id: model.model,
    label: "Shared model",
    providerName: "Alpha AI",
  }));
  expectLinearTime(() => {
    const labels = usageModelLabels(models, catalog, "Unlisted model");
    expect(labels.options).toHaveLength(models.length);
    expect(labels.byKey.get(usageModelKey(models[0]!))).toBe(labels.options[0]);
    expect(labels.options[0]?.label).toBe("1. Shared model (Alpha AI)");
    expect(labels.byKey.get(usageModelKey(models.at(-1)!))?.label).toBe(
      "100000. Shared model (Alpha AI)",
    );
  });
});

it("keeps zero usage at the baseline, makes unknown usage full-height, and scales known usage", () => {
  const points = [0, null, 1, 500, 1000].map((totalTokens) => ({ totalTokens }));
  const bars = usageHistoryBars(points);
  expect(bars.map(({ barHeight }) => barHeight)).toEqual([0, 100, 4, 50, 100]);
  expect(bars.map(({ unknownTokens }) => unknownTokens)).toEqual([
    false,
    true,
    false,
    false,
    false,
  ]);
});

it("shows the model id when the catalog has no name for it", () => {
  const models = [
    { provider: "openai-compatible", model: "listed-model" },
    { provider: "openai-compatible", model: "unlisted-model" },
    { provider: "custom", model: "unnamed-model" },
  ];
  const catalog = [
    {
      provider: "openai-compatible",
      id: "listed-model",
      label: "Listed model",
      providerName: "OpenAI-compatible",
    },
  ];
  const labels = usageModelLabels(models, catalog, undefined);
  expect(labels.options.map((option) => option.label)).toEqual([
    "Listed model",
    "unlisted-model",
    "unnamed-model",
  ]);
  expect(labels.labelsFor(models[0]!)).toEqual({
    modelLabel: "Listed model",
    providerLabel: "OpenAI-compatible",
  });
  expect(labels.labelsFor(models[1]!)).toEqual({
    modelLabel: "unlisted-model",
    providerLabel: "OpenAI-compatible",
  });
  expect(labels.labelsFor(models[2]!)).toEqual({
    modelLabel: "unnamed-model",
    providerLabel: undefined,
  });
});

it("keeps the fallback until the catalog is available", () => {
  const labels = usageModelLabels(
    [{ provider: "openai-compatible", model: "pending-model" }],
    [],
    "Loading model name…",
  );
  expect(labels.options[0]?.label).toBe("Loading model name…");
  expect(labels.options[0]?.providerLabel).toBeUndefined();
});

const compatibleCatalog = [
  {
    provider: "openai-compatible",
    id: "listed-model",
    label: "Listed model",
    providerName: "OpenAI-compatible",
  },
];
const compatibleUsage = [
  { provider: "openai-compatible", model: "home-model" },
  { provider: "openai-compatible", model: "default-model" },
  { provider: "openai-compatible", model: "other-model" },
];

it("names a compatible model by the connection the member renamed", () => {
  const labels = usageModelLabels(compatibleUsage, compatibleCatalog, undefined, [
    { provider: "openai-compatible", label: "Home gateway", enabledModelIds: ["home-model"] },
    // An unrenamed connection still reads as the provider, and another provider is not one.
    { provider: "openai-compatible", label: "OpenAI-compatible", modelId: "default-model" },
    { provider: "alpha", label: "Work key", enabledModelIds: ["other-model"] },
  ]);
  expect(compatibleUsage.map((model) => labels.labelsFor(model).providerLabel)).toEqual([
    "OpenAI-compatible (Home gateway)",
    "OpenAI-compatible",
    "OpenAI-compatible",
  ]);
});

it("keeps the provider when a renamed connection shares a model with a default connection", () => {
  const labels = usageModelLabels(compatibleUsage, compatibleCatalog, undefined, [
    { provider: "openai-compatible", label: "Home gateway", enabledModelIds: ["home-model"] },
    { provider: "openai-compatible", label: "OpenAI-compatible", modelId: "home-model" },
  ]);
  expect(labels.labelsFor(compatibleUsage[0]!).providerLabel).toBe("OpenAI-compatible");
});

it("uses the named endpoint for a connection with the default label", () => {
  const labels = usageModelLabels(compatibleUsage, compatibleCatalog, undefined, [
    {
      provider: "openai-compatible",
      label: "OpenAI-compatible",
      endpointName: "Example endpoint",
      modelId: "home-model",
    },
  ]);
  expect(labels.labelsFor(compatibleUsage[0]!).providerLabel).toBe("Example endpoint");
});
