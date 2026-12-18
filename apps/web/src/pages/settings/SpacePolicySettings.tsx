import { useLingui } from "@lingui/react/macro";
import type { SpacePolicy } from "@rakazo/contracts";
import { meetingActionSettings, parseModelOptionKey, spacePolicySettings } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { meetingActionLabel } from "@rakazo/i18n/meeting";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SettingsGroup, SettingsSwitchRow } from "../../components/settings/SettingsRows";
import { spaceQueries, useQueryUserId, useSave, useSpaceQueries } from "../../lib/query/query";
import { ChatModelPicker } from "../shell/chat/chat-model-picker";

/**
 * The limits a Space's owner sets for everyone in it. Shown to its owners once someone else
 * belongs to it, or while a limit is set.
 */
export function SpacePolicySettings({ spaceId }: { spaceId: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const userId = useQueryUserId();
  const view = useQuery(queries.spacePolicy.get.queryOptions()).data;
  // The members list Members settings already reads.
  const members = useQuery(
    spaceQueries(userId, spaceId).spaces.members.list.queryOptions({ input: { spaceId } }),
  ).data?.members;
  const catalog = useQuery(queries.models.list.queryOptions()).data ?? [];
  const me = useQuery(queries.me.queryOptions()).data;
  const save = useSave({
    save: async (next: SpacePolicy, rpc) => {
      const saved = await rpc.spacePolicy.save(next);
      await writeSaved(queryClient, queries.spacePolicy.get.queryKey(), () => saved);
    },
    failed: t`Something went wrong. Try again.`,
  });
  const settings = spacePolicySettings(
    view,
    members?.length ?? 0,
    catalog.map(localizeModelEntry),
    me && { provider: me.defaultProvider, modelId: me.defaultModel },
  );
  if (!settings) return null;
  const { policy, modelKey, firstModel } = settings;
  const disabled = save.pending;

  return (
    <SettingsGroup title={t`Policies`} data-testid="space-policy">
      <SettingsSwitchRow
        label={t`Same model for every bot`}
        data-testid="space-policy-model"
        checked={Boolean(policy.model)}
        disabled={disabled || (!policy.model && !firstModel)}
        onCheckedChange={(on) => save.run(settings.change({ model: on ? firstModel : null }))}
      >
        {policy.model ? (
          <div className="pt-3">
            <ChatModelPicker
              choices={settings.modelChoices}
              value={modelKey}
              disabled={disabled}
              onChange={(key) => {
                const picked = parseModelOptionKey(key);
                if (picked)
                  save.run(
                    settings.change({
                      model: { provider: picked.provider, modelId: picked.modelId },
                    }),
                  );
              }}
            />
          </div>
        ) : null}
      </SettingsSwitchRow>
      <SettingsSwitchRow
        label={t`Members can create bots`}
        data-testid="space-policy-bots"
        checked={policy.membersCreateBots}
        disabled={disabled}
        onCheckedChange={(on) => save.run(settings.change({ membersCreateBots: on }))}
      />
      <SettingsSwitchRow
        label={t`Limit tools`}
        data-testid="space-policy-tools"
        checked={policy.allowedTools !== null}
        disabled={disabled}
        onCheckedChange={(on) => save.run(settings.limitTools(on))}
      >
        {policy.allowedTools !== null && settings.tools.length ? (
          <SettingsGroup className="mt-3">
            {settings.tools.map((tool) => (
              <SettingsSwitchRow
                key={tool.key}
                label={tool.name}
                checked={settings.toolAllowed(tool.key)}
                disabled={disabled}
                onCheckedChange={(on) => save.run(settings.allowTool(tool.key, on))}
              />
            ))}
          </SettingsGroup>
        ) : null}
      </SettingsSwitchRow>
    </SettingsGroup>
  );
}

/**
 * What bots may do for someone who addresses them by voice in a meeting. Shown to the Space's
 * owners while meetings are on; anyone in a meeting can ask, so each starts off.
 */
export function MeetingActionSettings() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const view = useQuery(queries.spacePolicy.get.queryOptions()).data;
  const meetingsEnabled = useQuery(queries.me.queryOptions()).data?.meetingsEnabled;
  const save = useSave({
    save: async (next: SpacePolicy, rpc) => {
      const saved = await rpc.spacePolicy.save(next);
      await writeSaved(queryClient, queries.spacePolicy.get.queryKey(), () => saved);
    },
    failed: t`Something went wrong. Try again.`,
  });
  const settings = meetingActionSettings(view);
  if (!settings || !meetingsEnabled) return null;

  return (
    <SettingsGroup title={t`When asked in a meeting`} data-testid="space-meeting-actions">
      {settings.actions.map((action) => (
        <SettingsSwitchRow
          key={action}
          label={meetingActionLabel(action)}
          checked={settings.allowed(action)}
          disabled={save.pending}
          onCheckedChange={(on) => save.run(settings.allow(action, on))}
        />
      ))}
      <p className="mt-2 text-body-sm text-muted-foreground">
        {t`Anyone in the meeting can ask. Emails and new events wait for your approval in the chat.`}
      </p>
    </SettingsGroup>
  );
}
