import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { planWindowRemainingPercent } from "@rakazo/contracts";
import { formatTimeUntil } from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { dateLocaleForUi, useUiLocale } from "../../lib/i18n/i18n";
import { accountRpcQuery, queryClient, useSave } from "../../lib/query/query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

function futureResetText(resetsAt: string | null, locale: string): string {
  if (!resetsAt) return "";
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= Date.now()) return "";
  return formatTimeUntil(resetsAt, locale);
}

/** Native Settings group showing provider-reported remaining subscription allowance. */
export function SubscriptionAllowanceGroup({ credentialId }: { credentialId: string }) {
  const { t } = useLingui();
  const locale = dateLocaleForUi(useUiLocale());
  const limitsQuery = accountRpcQuery("usage/limits");
  const { data: plans = [] } = useQuery({ ...limitsQuery, staleTime: 60_000 }, queryClient);
  const refresh = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (_input: undefined, send) => {
      const next = await send("usage/limits", { refresh: true });
      queryClient.setQueryData(limitsQuery.queryKey, next);
    },
  });
  const plan = plans.find((entry) => entry.credentialId === credentialId);
  if (!plan) return null;
  const period = { session: t`Session`, week: t`Weekly`, month: t`Monthly` };
  return (
    <SettingsGroup
      accessibilityLabel={t`Subscription allowance`}
      label={t`Subscription allowance`}
      footer={plan.status === "stale" ? t`Showing last reading` : undefined}
    >
      {plan.windows.length ? (
        plan.windows.map((window) => {
          const reset = futureResetText(window.resetsAt, locale);
          const remaining = Math.round(planWindowRemainingPercent(window));
          return (
            <SettingsRow
              key={window.period}
              accessible
              title={period[window.period]}
              detail={reset ? t`Resets in ${ph({ reset })}` : undefined}
              value={t`${ph({ remaining })}% left`}
            />
          );
        })
      ) : (
        <SettingsRow key="unavailable" accessible title={t`Allowance unavailable right now.`} />
      )}
      <SettingsRow
        key="refresh"
        accessibilityRole="button"
        disabled={refresh.pending}
        title={refresh.pending ? t`Refreshing…` : t`Refresh`}
        onPress={() => refresh.run(undefined)}
      />
    </SettingsGroup>
  );
}
