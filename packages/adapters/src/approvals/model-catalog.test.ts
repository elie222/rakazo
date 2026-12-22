import { expect, it } from "vitest";
import { decisionModel, decisionModelCatalog } from "./decision-models.js";

it.each([
  ["openrouter", "typesafe/jev-1.14", 0.042, "https://openrouter.ai/typesafe/jev-1.14"],
  [
    "typesafe",
    "jev-latest",
    0.042,
    "https://help.typesafe.ai/articles/5187202169-how-much-does-jev-cost",
  ],
  [
    "typesafe",
    "jev-1.14",
    0.042,
    "https://help.typesafe.ai/articles/5187202169-how-much-does-jev-cost",
  ],
  [
    "openrouter",
    "microsoft/microsoft-decision-1.1",
    0.042,
    "https://openrouter.ai/microsoft/microsoft-decision-1.1",
  ],
  ["opencode-go", "jev-1.14", 0.042, "https://opencode.ai/docs/console/go/"],
  ["opencode-go", "gemini-decision-1", 0.1, "https://opencode.ai/docs/console/go/"],
  ["opencode-go", "gpt-6-luna-decision", 0.1, "https://opencode.ai/docs/console/go/"],
  ["opencode-go", "jev-1.16", 0.042, "https://opencode.ai/docs/console/go/"],
  ["opencode-go", "gemini-decision-2", 0.1, "https://opencode.ai/docs/console/go/"],
  ["opencode", "jev-1.14", 0.042, "https://opencode.ai/docs/console/models/"],
  ["opencode", "gemini-decision-1", 0.1, "https://opencode.ai/docs/console/models/"],
  ["opencode", "gpt-6-luna-decision", 0.1, "https://opencode.ai/docs/console/models/"],
  ["opencode", "jev-1.16", 0.042, "https://opencode.ai/docs/console/models/"],
  ["opencode", "gemini-decision-2", 0.1, "https://opencode.ai/docs/console/models/"],
])(
  "resolves %s/%s through its provider descriptor",
  (provider, id, inputUsdPerMillion, pricingUrl) => {
    expect(decisionModel(provider, id)).toMatchObject({ inputUsdPerMillion, pricingUrl });
  },
);
it("keeps protocol IDs provider-scoped and publishes only declared catalog entries", () => {
  expect(decisionModel("openrouter", "jev-latest")).toBeUndefined();
  expect(decisionModel("openrouter", "jev-1.14")).toBeUndefined();
  expect(decisionModel("opencode-go", "typesafe/jev-1.14")).toBeUndefined();
  expect(decisionModel("unknown", "jev-latest")).toBeUndefined();
  expect(decisionModelCatalog()).toEqual([
    expect.objectContaining({
      provider: "openrouter",
      id: "typesafe/jev-1.14",
      protocol: "decisions",
      // The connection form offers zero data retention only where the catalog says it holds.
      dataRetentionControl: true,
    }),
    expect.objectContaining({
      provider: "openrouter",
      id: "microsoft/microsoft-decision-1.1",
      protocol: "decisions",
      dataRetentionControl: true,
    }),
    expect.objectContaining({ provider: "opencode-go", id: "jev-1.14", protocol: "decisions" }),
    expect.objectContaining({
      provider: "opencode-go",
      id: "gemini-decision-1",
      protocol: "decisions",
    }),
    expect.objectContaining({
      provider: "opencode-go",
      id: "gpt-6-luna-decision",
      protocol: "decisions",
    }),
    expect.objectContaining({ provider: "opencode-go", id: "jev-1.16", protocol: "decisions" }),
    expect.objectContaining({
      provider: "opencode-go",
      id: "gemini-decision-2",
      protocol: "decisions",
    }),
    expect.objectContaining({ provider: "opencode", id: "jev-1.14", protocol: "decisions" }),
    expect.objectContaining({
      provider: "opencode",
      id: "gemini-decision-1",
      protocol: "decisions",
    }),
    expect.objectContaining({
      provider: "opencode",
      id: "gpt-6-luna-decision",
      protocol: "decisions",
    }),
    expect.objectContaining({ provider: "opencode", id: "jev-1.16", protocol: "decisions" }),
    expect.objectContaining({
      provider: "opencode",
      id: "gemini-decision-2",
      protocol: "decisions",
    }),
  ]);
  for (const entry of decisionModelCatalog().filter((item) => item.provider !== "openrouter")) {
    expect(entry.dataRetentionControl).toBeUndefined();
  }
});
