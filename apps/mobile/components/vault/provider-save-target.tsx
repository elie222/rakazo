import { useLingui } from "@lingui/react/macro";
import type { ProviderSaveTargets, ProviderSaveTo } from "@rakazo/contracts";
import { ANY_LOGIN_BOT } from "@rakazo/contracts";
import { SettingsGroup } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

const VAULT = "";

/** The New login sheet's choice of where the login is saved, and the bot once a provider is picked. */
export function ProviderSaveTarget({
  targets,
  value,
  onChange,
  disabled,
}: {
  targets: ProviderSaveTargets;
  value: ProviderSaveTo | null;
  onChange: (next: ProviderSaveTo | null) => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
  return (
    <SettingsGroup>
      <MenuPicker
        key="in"
        label={t`Save in`}
        disabled={disabled}
        value={value?.connectionId ?? VAULT}
        choices={[
          { key: VAULT, label: t`Vault` },
          ...targets.providers.map((provider) => ({
            key: provider.connectionId,
            label: provider.label,
          })),
        ]}
        onChange={(connectionId) => {
          const provider = targets.providers.find((entry) => entry.connectionId === connectionId);
          onChange(
            provider
              ? { connectionId, label: provider.label, bot: value?.bot ?? ANY_LOGIN_BOT }
              : null,
          );
        }}
      />
      {value ? (
        <MenuPicker
          key="bot"
          label={t`Bot`}
          divider
          disabled={disabled}
          value={value.bot}
          choices={[
            { key: ANY_LOGIN_BOT, label: t`Any login bot` },
            ...targets.bots.map((bot) => ({ key: bot.botId, label: bot.name })),
          ]}
          onChange={(bot) => onChange({ ...value, bot })}
        />
      ) : null}
    </SettingsGroup>
  );
}
