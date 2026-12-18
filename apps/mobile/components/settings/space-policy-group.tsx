import { useLingui } from "@lingui/react/macro";
import type { SpacePolicy } from "@rakazo/contracts";
import { meetingActionSettings, parseModelOptionKey, spacePolicySettings } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { meetingActionLabel } from "@rakazo/i18n/meeting";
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
  const catalog = useQuery(rpcQuery("models/list", undefined, spaceId), queryClient).data;
  const me = useQuery(rpcQuery("me", undefined, spaceId), queryClient).data;
  const save = useSave({
    target,
    save: async (next: SpacePolicy, send) => {
      const saved = await send("spacePolicy/save", next);
      await writeSaved(queryClient, read.queryKey, () => saved);
    },
    onFailed: (failure) =>
      announceToScreenReader(errorText(failure, t`Could not save that preference`)),
  });
  const settings = spacePolicySettings(
    view,
    members?.length ?? 0,
    (catalog ?? []).map(localizeModelEntry),
    me && { provider: me.defaultProvider, modelId: me.defaultModel },
  );
  if (!settings) return null;
  const { policy, modelKey, firstModel } = settings;
  const disabled = save.pending;

  return (
    <SettingsGroup accessibilityLabel={t`Policies`} label={t`Policies`}>
      <SettingsSwitch
        label={t`Same model for every bot`}
        value={Boolean(policy.model)}
        disabled={disabled || (!policy.model && !firstModel)}
        onChange={(on) => save.run(settings.change({ model: on ? firstModel : null }))}
      />
      {policy.model ? (
        <MenuPicker
          label={t`Model`}
          choices={settings.modelChoices}
          value={modelKey}
          disabled={disabled}
          onChange={(key) => {
            const picked = parseModelOptionKey(key);
            if (picked)
              save.run(
                settings.change({ model: { provider: picked.provider, modelId: picked.modelId } }),
              );
          }}
        />
      ) : null}
      <SettingsSwitch
        label={t`Members can create bots`}
        value={policy.membersCreateBots}
        disabled={disabled}
        onChange={(on) => save.run(settings.change({ membersCreateBots: on }))}
      />
      <SettingsSwitch
        label={t`Limit tools`}
        value={policy.allowedTools !== null}
        disabled={disabled}
        onChange={(on) => save.run(settings.limitTools(on))}
      />
      {policy.allowedTools !== null
        ? settings.tools.map((tool) => (
            <SettingsSwitch
              key={tool.key}
              label={tool.name}
              value={settings.toolAllowed(tool.key)}
              disabled={disabled}
              onChange={(on) => save.run(settings.allowTool(tool.key, on))}
            />
          ))
        : null}
    </SettingsGroup>
  );
}

/**
 * What bots may do for someone who addresses them by voice in a meeting. Shown to the Space's
 * owners while meetings are on; anyone in a meeting can ask, so each starts off.
 */
export function MeetingActionsGroup({
  spaceId,
  target,
}: {
  spaceId: string;
  target: SettingsTarget;
}) {
  const { t } = useLingui();
  const read = rpcQuery("spacePolicy/get", undefined, spaceId);
  const view = useQuery(read, queryClient).data;
  const meetingsEnabled = useQuery(rpcQuery("me", undefined, spaceId), queryClient).data
    ?.meetingsEnabled;
  const save = useSave({
    target,
    save: async (next: SpacePolicy, send) => {
      const saved = await send("spacePolicy/save", next);
      await writeSaved(queryClient, read.queryKey, () => saved);
    },
    onFailed: (failure) =>
      announceToScreenReader(errorText(failure, t`Could not save that preference`)),
  });
  const settings = meetingActionSettings(view);
  if (!settings || !meetingsEnabled) return null;

  return (
    <SettingsGroup
      accessibilityLabel={t`When asked in a meeting`}
      label={t`When asked in a meeting`}
      footer={t`Anyone in the meeting can ask. Emails and new events wait for your approval in the chat.`}
    >
      {settings.actions.map((action) => (
        <SettingsSwitch
          key={action}
          label={meetingActionLabel(action)}
          value={settings.allowed(action)}
          disabled={save.pending}
          onChange={(on) => save.run(settings.allow(action, on))}
        />
      ))}
    </SettingsGroup>
  );
}
