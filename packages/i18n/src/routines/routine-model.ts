import { t } from "@lingui/core/macro";
import type {
  Bot,
  Me,
  ModelCatalogEntry,
  ModelCredential,
  Routine,
  SpacePolicy,
} from "@rakazo/contracts";
import {
  botModelKey,
  catalogEntryFor,
  connectedModelChoices,
  connectionForModelChoice,
  modelDefaultThinkingLevel,
  modelOptionKey,
  modelPickerThinkingLevels,
  parseModelOptionKey,
} from "@rakazo/core";
import { localizeModelEntry } from "../model-provider.js";
import { thinkingLevelLabel } from "../thinking-level.js";

function connectedModelOptions(credentials: ModelCredential[], catalog: ModelCatalogEntry[]) {
  return connectedModelChoices(credentials, catalog.map(localizeModelEntry), {
    connectedOnly: true,
  });
}

type ModelContext = {
  credentials?: ModelCredential[];
  catalog?: ModelCatalogEntry[];
  bot?: Pick<Bot, "modelProvider" | "modelId" | "modelCredentialId" | "thinkingLevel">;
  me?: Pick<
    Me,
    "defaultProvider" | "defaultModel" | "defaultCredentialId" | "defaultThinkingLevel"
  > | null;
  locked?: SpacePolicy["model"];
};

export type RoutineModels = ReturnType<typeof routineModels>;

/** Build the choices once for the whole list. A different member's connection is never the viewer's. */
export function routineModels({ credentials, catalog, bot, me, locked }: ModelContext) {
  const ready = Boolean(credentials && catalog);
  const connected = credentials?.filter((row) => !row.reconnectRequired);
  const options = connected && catalog ? connectedModelOptions(connected, catalog) : [];
  const botLabel = t`Bot's model`;
  const fallbackLabel = t`Using bot's model (disconnected)`;
  const mainKey =
    me?.defaultProvider && me.defaultModel
      ? modelOptionKey(me.defaultProvider, me.defaultModel)
      : "";
  const botKey = locked
    ? modelOptionKey(locked.provider, locked.modelId)
    : (bot && botModelKey(bot)) ||
      (me?.defaultProvider && me.defaultModel
        ? modelOptionKey(me.defaultProvider, me.defaultModel, me.defaultCredentialId)
        : "");

  function details(key: string, own = true) {
    const model = parseModelOptionKey(key);
    const entry =
      model && catalog ? catalogEntryFor(catalog, model.provider, model.modelId) : undefined;
    const credential = model && own ? connectionForModelChoice(connected ?? [], model) : undefined;
    const option =
      own && model
        ? options.find((item) => item.provider === model.provider && item.modelId === model.modelId)
        : undefined;
    const levels = modelPickerThinkingLevels(credential, entry, model?.modelId);
    // The main role follows the model, even when the bot uses a different connection for it.
    const mainLevel =
      own && model && modelOptionKey(model.provider, model.modelId) === mainKey
        ? me?.defaultThinkingLevel
        : null;
    const defaultLevel =
      mainLevel ??
      (levels.length && own ? modelDefaultThinkingLevel(credential, model?.modelId, levels) : null);
    return {
      label:
        (model && credential?.modelLabels?.[model.modelId]) ?? option?.modelLabel ?? entry?.label,
      levels,
      defaultLevel,
      option,
    };
  }

  function picker(key: string) {
    const selected = details(key);
    const missing = key && !selected.option;
    const thinking =
      selected.option && !locked && selected.levels.length && selected.defaultLevel
        ? [
            { key: "", label: t`Default (${thinkingLevelLabel(selected.defaultLevel)})` },
            ...selected.levels.map((level) => ({ key: level, label: thinkingLevelLabel(level) })),
          ]
        : [];
    return {
      models: [
        { key: "", label: botLabel },
        ...(missing ? [{ key, label: ready ? fallbackLabel : t`Loading…`, disabled: true }] : []),
        ...options,
      ],
      thinking,
    };
  }

  function display(
    routine: Pick<Routine, "modelProvider" | "modelId" | "thinkingLevel" | "editable">,
  ) {
    const key = botModelKey(routine);
    const own = routine.editable !== false;
    const selected = details(key, own);
    const fallback = Boolean(key && own && ready && !selected.option && !locked);
    const inherited = !key || fallback;
    const active =
      locked || inherited
        ? details(own || locked ? botKey : bot ? botModelKey(bot) : "", own)
        : selected;
    const model = active.label ?? (inherited ? botLabel : t`Custom model`);
    const saved = inherited ? bot?.thinkingLevel : routine.thinkingLevel;
    const level =
      locked && (inherited ? bot && botModelKey(bot) : key) !== botKey
        ? active.defaultLevel
        : (saved ?? active.defaultLevel);
    const thinking = level ? thinkingLevelLabel(level) : null;
    const name = inherited && !locked && model !== botLabel ? t`${model} (bot)` : model;
    const thinkingLabel = thinking && t`Thinking: ${thinking}`;
    const status = fallback ? t`Model disconnected` : null;
    const summary = [name, thinkingLabel].filter(Boolean).join(", ");
    return { name, thinking, thinkingLabel, summary, fallback, status };
  }
  return { locked, picker, display };
}
