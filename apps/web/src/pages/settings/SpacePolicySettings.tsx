import { useLingui } from "@lingui/react/macro";
import type { SpacePolicy } from "@rakazo/contracts";
import {
  chatModelChoices,
  connectedModelChoices,
  modelOptionKey,
  parseModelOptionKey,
} from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { Switch } from "@rakazo/ui-web";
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
  const credentials = useQuery(queries.models.credentials.queryOptions()).data ?? [];
  const catalog = useQuery(queries.models.list.queryOptions()).data ?? [];
  const me = useQuery(queries.me.queryOptions()).data;
  const save = useSave({
    save: async (next: SpacePolicy, rpc) => {
      const saved = await rpc.spacePolicy.save(next);
      await writeSaved(queryClient, queries.spacePolicy.get.queryKey(), () => saved);
    },
    failed: t`Something went wrong. Try again.`,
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
    connectedModelChoices(credentials, catalog.map(localizeModelEntry)),
    modelKey,
  );
  // Locking starts on the model bots already use by default.
  const firstModel =
    me?.defaultProvider && me.defaultModel
      ? { provider: me.defaultProvider, modelId: me.defaultModel }
      : choices[0]?.provider && choices[0].modelId
        ? { provider: choices[0].provider, modelId: choices[0].modelId }
        : null;
  const allowed = new Set(view.allowedTools ?? []);
  const disabled = save.pending;

  return (
    <SettingsGroup title={t`Policies`} data-testid="space-policy">
      <SettingsSwitchRow
        label={t`Same model for every bot`}
        data-testid="space-policy-model"
        checked={Boolean(view.model)}
        disabled={disabled || (!view.model && !firstModel)}
        onCheckedChange={(on) => change({ model: on ? firstModel : null })}
      >
        {view.model ? (
          <div className="pt-3">
            <ChatModelPicker
              choices={choices}
              value={modelKey}
              disabled={disabled}
              onChange={(key) => {
                const picked = parseModelOptionKey(key);
                if (picked)
                  change({ model: { provider: picked.provider, modelId: picked.modelId } });
              }}
            />
          </div>
        ) : null}
      </SettingsSwitchRow>
      <SettingsSwitchRow
        label={t`Members can create bots`}
        data-testid="space-policy-bots"
        checked={view.membersCreateBots}
        disabled={disabled}
        onCheckedChange={(on) => change({ membersCreateBots: on })}
      />
      <SettingsSwitchRow
        label={t`Limit tools`}
        data-testid="space-policy-tools"
        checked={view.allowedTools !== null}
        disabled={disabled}
        // Limiting starts from what is connected now, so nothing in use stops at once.
        onCheckedChange={(on) =>
          change({ allowedTools: on ? (view.tools ?? []).map((tool) => tool.key) : null })
        }
      >
        {view.allowedTools !== null && view.tools?.length ? (
          <ul className="mt-3 divide-y divide-border rounded-lg border border-border">
            {view.tools.map((tool) => (
              <li
                key={tool.key}
                className="flex min-h-10 items-center justify-between gap-3 px-3 text-body"
              >
                <span className="min-w-0 truncate">{tool.name}</span>
                <Switch
                  aria-label={tool.name}
                  checked={allowed.has(tool.key)}
                  disabled={disabled}
                  onCheckedChange={(on) =>
                    change({
                      allowedTools: on
                        ? [...allowed, tool.key]
                        : [...allowed].filter((key) => key !== tool.key),
                    })
                  }
                />
              </li>
            ))}
          </ul>
        ) : null}
      </SettingsSwitchRow>
    </SettingsGroup>
  );
}
