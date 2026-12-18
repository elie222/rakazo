import { Trans, useLingui } from "@lingui/react/macro";
import {
  integrationSummary,
  inventoryNote,
  inventoryUnavailable,
} from "@rakazo/i18n/integration-summary";
import { Spinner } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Notice } from "../../components/Notice";
import { SettingsPageHeader } from "../../components/settings/SettingsPageHeader";
import { SettingsGroup } from "../../components/settings/SettingsRows";
import { useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

export function OrganizationIntegrations({
  available,
  onBack,
}: {
  available: boolean;
  onBack: () => void;
}) {
  const { t } = useLingui();
  const inventory = useQuery({
    ...useSpaceQueries().organizations.integrations.queryOptions(),
    gcTime: 0,
    enabled: available,
    refetchOnWindowFocus: "always",
  });
  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t`Integrations`} onBack={onBack} />
      {!available ? (
        <p className="text-body text-muted-foreground">{inventoryUnavailable()}</p>
      ) : inventory.isPending ? (
        <Spinner aria-label={t`Loading…`} />
      ) : inventory.isError ? (
        <Notice tone="error">{errorText(inventory.error)}</Notice>
      ) : inventory.data.length ? (
        <SettingsGroup as="ul">
          {inventory.data.map((row) => {
            const { title, detail } = integrationSummary(row);
            return (
              <li
                key={row.name ?? row.kind}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-body"
              >
                <span>{title}</span>
                <span className="text-muted-foreground text-body-sm">{detail}</span>
              </li>
            );
          })}
        </SettingsGroup>
      ) : (
        <p className="text-body text-muted-foreground">
          <Trans>No integrations recorded</Trans>
        </p>
      )}
      {available && inventory.isSuccess ? (
        <p className="text-body-sm text-muted-foreground">{inventoryNote()}</p>
      ) : null}
    </div>
  );
}
