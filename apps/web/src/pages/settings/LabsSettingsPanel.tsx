import { useLingui } from "@lingui/react/macro";
import type { LabFeature } from "@rakazo/contracts";
import { withLab } from "@rakazo/contracts";
import { SettingsGroup, SettingsSwitchRow } from "../../components/settings/SettingsRows";
import { useSave } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";

export function LabsSettingsPanel({
  labs,
  available,
  onLabsChange,
}: {
  labs: readonly LabFeature[];
  available: readonly LabFeature[];
  /** Saves the whole list; rejects after rolling back. */
  onLabsChange: (labs: LabFeature[], client: RpcClient) => Promise<void>;
}) {
  const { t } = useLingui();
  const save = useSave({
    save: (next: LabFeature[], client) => onLabsChange(next, client),
    failed: t`Couldn't update Labs`,
  });
  const copy: Record<LabFeature, { title: string; description: string }> = {
    board: { title: t`Board`, description: t`A kanban board of tickets your bots can work on` },
    brief_updates: {
      title: t`Short texts`,
      description: t`A bot setting to reply in a few short messages, like texting, with its working kept out of the chat`,
    },
    texted_codes: {
      title: t`Texted codes`,
      description: t`A device of yours sends in the codes texted to you when a bot signs in for you`,
    },
  };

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
          onCheckedChange={(checked) => save.run(withLab(labs, feature, checked))}
        />
      ))}
    </SettingsGroup>
  );
}
