import type { ThinkingLevel } from "@rakazo/contracts";
import { botModelKey, botModelPick, botModelState } from "@rakazo/core/bot-model";
import { groupModelChoices } from "@rakazo/core/model-providers";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export const botModelSources: Pick<Sources, "botModel" | "saveBotModel" | "saveBotThinking"> = {
  // The models a bot can switch to, grouped by connection, and the thinking levels the model in
  // effect offers. Every release is listed, since a menu has no room for the other clients'
  // "Show more".
  botModel: async ([botId], store) => {
    const [bot, me, catalog, credentials] = await Promise.all([
      rpc(store, "bots/get", { botId }),
      rpc(store, "me", {}),
      rpc(store, "models/list", {}),
      rpc(store, "models/credentials", {}),
    ]);
    const modelKey = botModelKey(bot);
    const state = botModelState({ credentials, catalog, me, modelKey });
    const defaultKey =
      state.choices.find((choice) => state.savedModelKey(choice.key) === "")?.key ?? "";
    const groups = groupModelChoices(state.choices, "").map((group) => ({
      key: group.key,
      heading: group.heading ?? "",
      choices: group.data.map((choice) => ({
        key: choice.key,
        title: choice.title ?? choice.label,
      })),
    }));
    // A saved level the model in effect does not offer runs at the model's default.
    const thinking =
      bot.thinkingLevel && state.thinkingLevels.includes(bot.thinkingLevel)
        ? bot.thinkingLevel
        : state.defaultThinkingLevel;
    return {
      name: state.selectedName ?? "Choose a model",
      shownKey: state.shownKey,
      defaultKey,
      savedKey: state.selectedModelKey,
      // Both menus skip this row when selecting it would leave the saved route unchanged.
      pinnedRowKey: state.pickedModelKey(state.shownKey) === undefined ? state.shownKey : "",
      groups,
      thinking,
      thinkingTitle: state.thinkingLevels.length ? THINKING_LABELS[thinking] : "",
      defaultThinking: state.defaultThinkingLevel,
      savedThinking: bot.thinkingLevel ?? "",
      levels: state.thinkingLevels.map((level) => ({ key: level, title: THINKING_LABELS[level] })),
      nothingConnected: state.nothingConnected,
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
