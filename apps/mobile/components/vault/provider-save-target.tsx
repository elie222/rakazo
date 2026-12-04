import { useLingui } from "@lingui/react/macro";
import type { ProviderSaveTargets, ProviderSaveView } from "@rakazo/contracts";
import { siteHost } from "@rakazo/core";
import { SettingsGroup } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

export const ANY_BOT = "*";

/** The site under a save's title; none when the title is the site's host, as it is without one typed. */
export function saveSiteLine(save: Pick<ProviderSaveView, "site" | "title">): string | undefined {
  const host = siteHost(save.site);
  return host === save.title ? undefined : host;
}
const VAULT = "";

/** Where a new login goes when it isn't the vault: a provider, and which bot may use it. */
export type ProviderSaveTo = { connectionId: string; label: string; bot: string };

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
            provider ? { connectionId, label: provider.label, bot: value?.bot ?? ANY_BOT } : null,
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
            { key: ANY_BOT, label: t`Any login bot` },
            ...targets.bots.map((bot) => ({ key: bot.botId, label: bot.name })),
          ]}
          onChange={(bot) => onChange({ ...value, bot })}
        />
      ) : null}
    </SettingsGroup>
  );
}
