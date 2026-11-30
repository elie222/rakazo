import type { ThinkingLevel } from "@rakazo/contracts";
import { botModelPick, botModelState } from "@rakazo/core/bot-model";
import {
  collapseOlderModels,
  groupModelChoices,
  modelOptionKey,
} from "@rakazo/core/model-providers";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export const botModelSources: Pick<Sources, "botModel" | "saveBotModel" | "saveBotThinking"> = {
  // The models a bot can switch to, grouped by connection with older versions held back, as the
  // other clients' pickers list them, and the thinking levels the model in effect offers.
  botModel: async ([botId], store) => {
    const [bot, me, catalog, credentials] = await Promise.all([
      rpc(store, "bots/get", { botId }),
      rpc(store, "me", {}),
      rpc(store, "models/list", {}),
      rpc(store, "models/credentials", {}),
    ]);
    const modelKey =
      bot.modelProvider && bot.modelId ? modelOptionKey(bot.modelProvider, bot.modelId) : "";
    const state = botModelState({ credentials, catalog, me, modelKey });
    const defaultKey =
      state.choices.find((choice) => state.savedModelKey(choice.key) === "")?.key ?? "";
    const groups = collapseOlderModels(
      groupModelChoices(state.choices, ""),
      state.shownKey,
      new Set(),
    ).map((group) => ({
      key: group.key,
      heading: group.heading ?? "",
      choices: group.data.map((choice) => ({
        key: choice.key,
        title: choice.title ?? choice.label,
      })),
    }));
    const thinking = bot.thinkingLevel ?? state.defaultThinkingLevel;
    return {
      name: state.selectedName ?? "Choose a model",
      shownKey: state.shownKey,
      defaultKey,
      groups,
      thinking,
      thinkingTitle: state.thinkingLevels.length ? THINKING_LABELS[thinking] : "",
      defaultThinking: state.defaultThinkingLevel,
      levels: state.thinkingLevels.map((level) => ({ key: level, title: THINKING_LABELS[level] })),
      inComposer: me.chatPreferences?.composerModelPicker === true,
    };
  },

  // A pick of the Space default's model saves none, so the bot keeps following the default.
  saveBotModel: ([botId, key, defaultKey], store) =>
    reply(async () => {
      await rpc(store, "bots/update", { botId, ...botModelPick(key === defaultKey ? "" : key) });
    }),

  // A pick of the model's default level saves none, so the bot keeps following it.
  saveBotThinking: ([botId, level, defaultLevel], store) =>
    reply(async () => {
      await rpc(store, "bots/update", {
        botId,
        thinkingLevel: level === defaultLevel ? null : (level as ThinkingLevel),
      });
    }),
};
