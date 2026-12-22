import type { ModelSettings, ThinkingLevel } from "@rakazo/contracts";
import { connectedModelLabel } from "@rakazo/contracts/model-backups";
import {
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
} from "@rakazo/contracts/model-connections";
import {
  catalogEntryFor,
  connectionServesModel,
  credentialModelSettings,
  modelCapabilitiesConfigurable,
  modelDefaultThinkingLevel,
  modelHasOwnSettings,
  modelSettingsDefaults,
  modelSettingsEditable,
  modelSettingsFields,
  modelSettingsRequest,
  modelSettingsThinkingLevels,
} from "@rakazo/core/model-settings-form";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";
import { THINKING_LABELS } from "../bots/bot-model.ts";
import { modelFromRef } from "./providers.ts";

type Options = Result<"modelOptions">;

const NOT_LOADED: Options = {
  loaded: false,
  gone: false,
  title: "",
  contextWindow: "",
  maxTokens: "",
  contextDefault: "",
  maxTokensDefault: "",
  capabilities: false,
  images: false,
  maxImages: "",
  thinking: "off",
  levels: [],
  own: false,
};

/** The connection and the model's catalog entry, or none once the connection no longer runs it. */
async function read(store: Store, credentialId: string, modelId: string) {
  const [credentials, catalog] = await Promise.all([
    rpc(store, "models/credentials", undefined),
    rpc(store, "models/list", undefined),
  ]);
  const credential = credentials.find((entry) => entry.id === credentialId);
  if (!credential || !modelId || !connectionServesModel(credential, catalog, modelId)) return null;
  const entry = catalogEntryFor(catalog, credential.provider, modelId);
  if (!modelSettingsEditable(credential, entry, modelId)) return null;
  const levels = modelSettingsThinkingLevels(credential, entry, modelId);
  const own = credentialModelSettings(credential, modelId);
  const saved = modelSettingsFields(own, entry, {
    level: modelDefaultThinkingLevel(credential, modelId),
    levels,
  });
  return { credential, entry, levels, own, saved };
}

const INVALID: Record<string, string> = {
  contextWindow: `Enter a whole number from 1 to ${MAX_MODEL_CONTEXT_WINDOW} for the context limit.`,
  maxTokens: `Enter a whole number from 1 to ${MAX_MODEL_MAX_TOKENS} for maximum output tokens.`,
  outputRoom: "Maximum output tokens must be below the context limit.",
  maxImagesPerPrompt: "Enter a whole number from 1 to 1000 for the image limit.",
};

export const modelOptionsSources: Pick<Sources, "modelOptions" | "saveModelOptions"> = {
  modelOptions: async ([credentialId, ref], store) => {
    if (!credentialId || !ref) return NOT_LOADED;
    const modelId = modelFromRef(ref);
    const found = await read(store, credentialId, modelId);
    if (!found) return { ...NOT_LOADED, loaded: true, gone: true };
    const { credential, entry, levels, saved } = found;
    const defaults = modelSettingsDefaults(
      credential.provider,
      entry,
      credential.modelDefaults?.[modelId],
    );
    return {
      loaded: true,
      gone: false,
      title: connectedModelLabel(credential, modelId, entry),
      contextWindow: saved.contextWindow,
      maxTokens: saved.maxTokens,
      contextDefault: defaults.contextWindow?.toString() ?? "",
      maxTokensDefault: defaults.maxTokens?.toString() ?? "",
      capabilities: modelCapabilitiesConfigurable(credential.provider, entry),
      images: saved.images,
      maxImages: saved.maxImagesPerPrompt,
      thinking: saved.thinkingLevel,
      levels: levels.map((level) => ({ key: level, title: THINKING_LABELS[level] })),
      own: modelHasOwnSettings(credential, modelId),
    };
  },

  // Saves the form, or with `reset` clears the model's own settings so it follows its card.
  saveModelOptions: (
    [credentialId, ref, contextWindow, maxTokens, images, maxImages, thinking, reset],
    store,
  ) =>
    reply(async () => {
      const modelId = modelFromRef(ref);
      let settings: ModelSettings = {};
      if (!reset) {
        const found = await read(store, credentialId, modelId);
        if (!found) throw new Refusal("This connection no longer runs this model.");
        const request = modelSettingsRequest({
          fields: {
            contextWindow,
            maxTokens,
            images,
            maxImagesPerPrompt: maxImages,
            thinkingLevel: thinking as ThinkingLevel,
          },
          provider: found.credential.provider,
          entry: found.entry,
          runs: found.credential.modelDefaults?.[modelId],
          followedThinkingLevel: found.own.thinkingLevel ? undefined : found.saved.thinkingLevel,
        });
        if (request.status === "invalid")
          throw new Refusal(INVALID[request.field] ?? "Check the values.");
        settings = request.settings;
      }
      await rpc(store, "models/saveModelSettings", { credentialId, modelId, settings });
    }),
};
