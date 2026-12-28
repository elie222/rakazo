import type { ModelCredential } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { routineModels } from "./routine-model.js";

const server: ModelCredential = {
  id: "server",
  label: "Server",
  provider: "openai-compatible",
  hasKey: true,
  isDefault: false,
  enabledModelIds: ["fast", "deep", "plain"],
  modelLabels: { fast: "Brief", deep: "Report", plain: "Basic" },
  modelSettings: {
    fast: { reasoning: true },
    deep: { reasoning: true },
    plain: { reasoning: false },
  },
  modelThinkingLevels: { fast: ["off", "low"], deep: ["high"] },
};
const bot = { modelProvider: server.provider, modelId: "deep", thinkingLevel: "high" as const };
const routine = { ...bot, modelId: "fast", thinkingLevel: "off" as const };

it("offers Off only when supported and hides thinking for a non-reasoning model", () => {
  const models = routineModels({ bot, catalog: [], credentials: [server] });
  expect(models.picker("openai-compatible::fast").thinking.map((row) => row.key)).toEqual([
    "",
    "off",
    "low",
  ]);
  expect(models.picker("openai-compatible::deep").thinking.map((row) => row.key)).toEqual([
    "",
    "high",
  ]);
  expect(models.picker("openai-compatible::plain").thinking).toEqual([]);
  expect(models.display(routine)).toMatchObject({
    name: "Brief",
    thinking: "Off",
    fallback: false,
  });
  expect(models.display({ ...routine, thinkingLevel: null })).toMatchObject({ thinking: "Low" });
});

it("uses the bot's model and effort only for a confirmed missing connection owned by the viewer", () => {
  const models = routineModels({
    bot,
    catalog: [],
    credentials: [{ ...server, enabledModelIds: ["deep"] }],
  });
  const inherited = models.display({ modelProvider: null, modelId: null, thinkingLevel: null });
  expect(models.display(routine)).toMatchObject({
    name: inherited.name,
    thinking: "High",
    fallback: true,
  });
  expect(models.display({ ...routine, editable: false })).toMatchObject({
    fallback: false,
    thinking: "Off",
  });
  expect(routineModels({ bot }).display(routine).fallback).toBe(false);
  expect(models.picker("openai-compatible::fast").thinking).toEqual([]);
});

it("uses main-role thinking before model settings, only on that model and for its owner", () => {
  const me = {
    defaultProvider: server.provider,
    defaultModel: "fast",
    defaultThinkingLevel: "off" as const,
  };
  const context = { me, catalog: [], credentials: [server] };
  const models = routineModels(context);
  const inherited = { modelProvider: null, modelId: null, thinkingLevel: null };
  const current = { ...routine, thinkingLevel: null };
  expect(models.display(inherited).thinking).toBe("Off");
  expect(models.display(current).thinking).toBe("Off");
  expect(models.picker("openai-compatible::fast").thinking[0]?.label).toContain("Off");
  expect(models.display({ ...current, thinkingLevel: "low" }).thinking).toBe("Low");
  expect(models.display({ ...bot, thinkingLevel: null }).thinking).toBe("High");
  expect(models.display({ ...current, editable: false }).thinking).toBeNull();
  expect(
    routineModels({ ...context, bot: { ...routine, thinkingLevel: "low" } }).display(inherited)
      .thinking,
  ).toBe("Low");
  expect(
    routineModels({ ...context, bot: current }).display({ ...bot, modelId: "gone" }).thinking,
  ).toBe("Off");
});

it("offers a managed CLI without a personal key and keeps other managed models out of routine choices", () => {
  const entry = {
    provider: "local-cli",
    id: "model",
    label: "Local",
    managed: true,
    billing: "",
    auth: "cli" as const,
  };
  const models = routineModels({
    credentials: [],
    catalog: [
      { ...entry, thinkingLevels: ["low", "high"] },
      { ...entry, provider: "hosted", auth: "api-key" },
    ],
  });
  const picker = models.picker("local-cli::model");
  expect(picker.models.map((row) => row.key)).toEqual(["", "local-cli::model"]);
  expect(picker.thinking.map((row) => row.key)).toEqual(["", "low", "high"]);
  expect(
    models.display({ modelProvider: entry.provider, modelId: entry.id, thinkingLevel: "high" }),
  ).toMatchObject({ name: "Local", thinking: "High", fallback: false });
});
