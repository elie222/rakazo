import { useLingui } from "@lingui/react/macro";
import type { SpacePolicy } from "@rakazo/contracts";
import {
  chatModelChoices,
  connectedModelChoices,
  modelOptionKey,
  parseModelOptionKey,
} from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { errorText } from "../../lib/api/user-error";
import { announceToScreenReader } from "../../lib/native/announce";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { MenuPicker } from "../ui/menu-picker";
import { SettingsGroup, SettingsSwitch } from "./settings-group";

/**
 * The limits a Space's owner sets for everyone in it. Shown to its owners once someone else
 * belongs to it, or while a limit is set.
 */
export function SpacePolicyGroup({ spaceId, target }: { spaceId: string; target: SettingsTarget }) {
  const { t } = useLingui();
  const read = rpcQuery("spacePolicy/get", undefined, spaceId);
  const view = useQuery(read, queryClient).data;
  const members = useQuery(rpcQuery("spaces/members/list", { spaceId }, spaceId), queryClient).data
    ?.members;
  const credentials = useQuery(
    rpcQuery("models/credentials", undefined, spaceId),
    queryClient,
  ).data;
  const catalog = useQuery(rpcQuery("models/list", undefined, spaceId), queryClient).data;
  const me = useQuery(rpcQuery("me", undefined, spaceId), queryClient).data;
  const save = useSave({
    target,
    save: async (next: SpacePolicy, send) =>
      queryClient.setQueryData(read.queryKey, await send("spacePolicy/save", next)),
    onFailed: (failure) =>
      announceToScreenReader(errorText(failure, t`Could not save that preference`)),
  });
  if (!view?.canEdit) return null;
  const limited = view.model || !view.membersCreateBots || view.allowedTools;
  if (!limited && (members?.length ?? 0) < 2) return null;

  const policy: SpacePolicy = {
    model: view.model,
    membersCreateBots: view.membersCreateBots,
    allowedTools: view.allowedTools,
  };
  const change = (patch: Partial<SpacePolicy>) => save.run({ ...policy, ...patch });
  const modelKey = view.model ? modelOptionKey(view.model.provider, view.model.modelId) : "";
  const choices = chatModelChoices(
    connectedModelChoices(credentials ?? [], (catalog ?? []).map(localizeModelEntry)),
    modelKey,
  );
  // Locking starts on the model bots already use by default.
  const firstChoice = choices[0];
  const firstModel =
    me?.defaultProvider && me.defaultModel
      ? { provider: me.defaultProvider, modelId: me.defaultModel }
      : firstChoice?.provider && firstChoice.modelId
        ? { provider: firstChoice.provider, modelId: firstChoice.modelId }
        : null;
  const allowed = new Set(view.allowedTools ?? []);
  const disabled = save.pending;

  return (
    <SettingsGroup accessibilityLabel={t`Policies`} label={t`Policies`}>
      <SettingsSwitch
        label={t`Same model for every bot`}
        value={Boolean(view.model)}
        disabled={disabled || (!view.model && !firstModel)}
        onChange={(on) => change({ model: on ? firstModel : null })}
      />
      {view.model ? (
        <MenuPicker
          label={t`Model`}
          choices={choices}
          value={modelKey}
          disabled={disabled}
          onChange={(key) => {
            const picked = parseModelOptionKey(key);
            if (picked) change({ model: { provider: picked.provider, modelId: picked.modelId } });
          }}
        />
      ) : null}
      <SettingsSwitch
        label={t`Members can create bots`}
        value={view.membersCreateBots}
        disabled={disabled}
        onChange={(on) => change({ membersCreateBots: on })}
      />
      <SettingsSwitch
        label={t`Limit tools`}
        value={view.allowedTools !== null}
        disabled={disabled}
        // Limiting starts from what is connected now, so nothing in use stops at once.
        onChange={(on) =>
          change({ allowedTools: on ? (view.tools ?? []).map((tool) => tool.key) : null })
        }
      />
      {view.allowedTools !== null
        ? (view.tools ?? []).map((tool) => (
            <SettingsSwitch
              key={tool.key}
              label={tool.name}
              value={allowed.has(tool.key)}
              disabled={disabled}
              onChange={(on) =>
                change({
                  allowedTools: on
                    ? [...allowed, tool.key]
                    : [...allowed].filter((key) => key !== tool.key),
                })
              }
            />
          ))
        : null}
    </SettingsGroup>
  );
}
