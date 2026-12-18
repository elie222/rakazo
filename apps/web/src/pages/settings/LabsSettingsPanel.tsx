import { useLingui } from "@lingui/react/macro";
import type { LabFeature } from "@rakazo/contracts";
import { SettingsGroup, SettingsSwitchRow } from "../../components/settings/SettingsRows";
import { useSave } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";

export function LabsSettingsPanel({
  labs,
  available,
  onLabToggle,
}: {
  labs: readonly LabFeature[];
  available: readonly LabFeature[];
  /** Toggles one feature; rejects after rolling back. */
  onLabToggle: (feature: LabFeature, enabled: boolean, client: RpcClient) => Promise<void>;
}) {
  const { t } = useLingui();
  const save = useSave({
    save: (next: { feature: LabFeature; enabled: boolean }, client) =>
      onLabToggle(next.feature, next.enabled, client),
    failed: t`Couldn't update Labs`,
  });
  const copy = useLabCopy();
  return (
    <SettingsGroup data-testid="settings-labs">
      {available.map((feature) => (
        <SettingsSwitchRow
          key={feature}
          label={copy[feature].title}
          description={copy[feature].description}
          data-testid={`lab-${feature}-toggle`}
          checked={labs.includes(feature)}
          disabled={save.pending}
          onCheckedChange={(checked) => save.run({ feature, enabled: checked })}
        />
      ))}
    </SettingsGroup>
  );
}

export function useLabCopy() {
  const { t } = useLingui();
  const copy: Record<LabFeature, { title: string; description: string }> = {
    mail: {
      title: t`Mail`,
      description: t`Read, reply to, and approve your bots' email conversations`,
    },
    calendar: {
      title: t`Calendar`,
      description: t`A unified calendar of dated records, routines, and meetings`,
    },
    board: {
      title: t`Tasks`,
      description: t`A shared task list and kanban board your bots can work on`,
    },
    collections: {
      title: t`CRM`,
      description: t`Track contacts, deals, projects, and custom lists your bots keep up to date`,
    },
    projects: {
      title: t`Projects`,
      description: t`Develop inside authorized Git repositories with isolated tasks, plans, diffs, and checks`,
    },
    brief_updates: {
      title: t`Short texts`,
      description: t`A bot setting to reply in a few short messages, like texting, with its working kept out of the chat`,
    },
  };

  return copy;
}
