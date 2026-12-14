import type { PlanLimitWindow } from "@autobots/contracts";
import { planUsagePercent } from "@autobots/contracts";
import { formatTimeUntil } from "@autobots/core";
import { Progress } from "@autobots/ui-web";
import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../lib/query/query";
import { SettingsGroup } from "../settings/SettingsRows";

/** Shared by the account menu and Settings > Usage; the server caches provider reads. */
export function usePlanUsage() {
  const queries = useSpaceQueries();
  const { data } = useQuery({ ...queries.usage.limits.queryOptions(), staleTime: 60_000 });
  const plans = data ?? [];
  return { plans };
}

/** What the account menu shows beside Usage, or null when there is nothing to watch. */
export function useUsageHint(): string | null {
  const { t } = useLingui();
  const { plans } = usePlanUsage();
  const used = planUsagePercent(plans);
  return used !== null ? t`${Math.round(used)}% used` : null;
}

function WindowUsage({ window }: { window: PlanLimitWindow }) {
  const { t, i18n } = useLingui();
  const label = { session: t`Session`, week: t`Weekly`, month: t`Monthly` }[window.period];
  const used = Math.round(window.usedPercent);
  const reset = formatTimeUntil(window.resetsAt, i18n.locale);
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-body-sm">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className="tabular-nums text-foreground">{used}%</span>
      </div>
      <Progress
        value={used}
        aria-label={label}
        className="mt-1.5 [&_[data-slot=progress-indicator]]:bg-link"
      />
      {reset ? (
        <p className="mt-1.5 truncate text-label text-muted-foreground">{t`Resets in ${reset}`}</p>
      ) : null}
    </div>
  );
}

/** Each subscription's allowances; the caller frames them. */
export function PlanUsageRows() {
  const { plans } = usePlanUsage();
  return (
    <div className="divide-y divide-border">
      {plans.map((plan) => (
        <div key={plan.credentialId} data-testid="plan-limits" className="px-4 py-3">
          <div className="mb-2.5 flex items-baseline justify-between gap-3">
            <span className="text-body font-medium text-foreground">{plan.name}</span>
            {plan.label !== plan.name ? (
              <span className="min-w-0 truncate text-body-sm text-muted-foreground">
                {plan.label}
              </span>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-x-5 gap-y-3">
            {plan.windows.map((window) => (
              <WindowUsage key={window.period} window={window} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Settings > Usage; renders nothing for a member with no subscription. */
export function PlanUsage() {
  const { plans } = usePlanUsage();
  if (!plans.length) return null;
  return (
    <SettingsGroup className="mb-3">
      <PlanUsageRows />
    </SettingsGroup>
  );
}
