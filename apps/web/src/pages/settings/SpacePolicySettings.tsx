import { useLingui } from "@lingui/react/macro";
import type { SpacePolicySaveInput } from "@rakazo/contracts";
import { parseModelOptionKey, spacePolicySettings } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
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
    save: async (next: SpacePolicySaveInput, rpc) => {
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
      {settings.showSharePages ? (
        <SettingsSwitchRow
          label={t`Share new pages with this Space`}
          data-testid="space-policy-share-pages"
          checked={policy.sharePagesWithSpace}
          disabled={disabled}
          onCheckedChange={(on) => save.run(settings.change({ sharePagesWithSpace: on }))}
        />
      ) : null}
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
