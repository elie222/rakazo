import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { expect, it } from "vitest";
import {
  usageFormatters,
  usageHistoryBars,
  usageModelKey,
  usageModelLabels,
} from "./usage-model-labels.js";

it("distinguishes a custom name from the localized filter reset without changing its key", () => {
  const model = { provider: "openai-compatible", model: "alpha" };
  const key = usageModelKey(model);
  const names = usageModelLabels(
    [model],
    [],
    "Unknown",
    new Map([[key, "Tous  les modèles"]]),
    "Tous les modèles",
  );
  expect(names.options[0]?.label).toBe("1. Tous  les modèles");
  expect(names.byKey.get(key)).toBe(names.options[0]);
});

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
    const labels = usageModelLabels(models, catalog, "Unlisted model", undefined, "All models");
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

it("marks a figure some calls did not report, without calling a lower bound an upper one", () => {
  const { figure } = usageFormatters("en-US", "day");
  expect(figure({ totalTokens: 1200, partial: ["totalTokens"] }, "totalTokens")).toBe("1,200+");
  expect(figure({ totalTokens: 1200, tokensPartial: true }, "totalTokens")).toBe("1,200+");
  expect(figure({ costUsd: 0.001 }, "costUsd")).toBe("<$0.01");
  expect(figure({ costUsd: 0.001, partial: ["costUsd"] }, "costUsd")).toBe("$0.00+");
  expect(figure({ costUsd: null, partial: ["totalTokens"] }, "costUsd")).toBe("—");
});
