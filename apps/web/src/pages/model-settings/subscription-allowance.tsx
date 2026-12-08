import { Trans, useLingui } from "@lingui/react/macro";
import type { PlanLimits, PlanLimitWindow } from "@rakazo/contracts";
import { planWindowRemainingPercent } from "@rakazo/contracts";
import { formatFutureTimeUntil } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { Button, Progress, SectionHeading } from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { SettingsGroup } from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";

function AllowanceWindow({ window }: { window: PlanLimitWindow }) {
  const { t, i18n } = useLingui();
  const label = { session: t`Session`, week: t`Weekly`, month: t`Monthly` }[window.period];
  const remaining = Math.round(planWindowRemainingPercent(window));
  const low = remaining <= 10;
  const reset = formatFutureTimeUntil(window.resetsAt, i18n.locale);
  return (
    <div className="min-w-0" data-testid={`allowance-window-${window.period}`}>
      <div className="flex items-baseline justify-between gap-2 text-body-sm">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className={low ? "tabular-nums text-warning" : "tabular-nums text-foreground"}>
          {t`${remaining}% left`}
        </span>
      </div>
      <Progress
        value={remaining}
        aria-label={label}
        className={
          low
            ? "mt-1.5 [&_[data-slot=progress-indicator]]:bg-warning"
            : "mt-1.5 [&_[data-slot=progress-indicator]]:bg-link"
        }
      />
      {reset ? (
        <p className="mt-1.5 truncate text-label text-muted-foreground">{t`Resets in ${reset}`}</p>
      ) : null}
    </div>
  );
}

/** Provider-reported remaining subscription allowance for one connected OAuth account. */
export function SubscriptionAllowance({ plan }: { plan: PlanLimits }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const refresh = useSave({
    failed: t`Could not refresh allowance`,
    save: async (_input: undefined, rpc) => {
      const next = await rpc.usage.limits({
        refresh: true,
        credentialId: plan.credentialId,
        includeUnavailable: true,
      });
      await writeSaved(
        queryClient,
        queries.usage.limits.queryKey({ input: { includeUnavailable: true } }),
        () => next,
      );
    },
  });

  return (
    <section className="mt-8" data-testid="subscription-allowance">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <SectionHeading variant="heading">
          <Trans>Subscription allowance</Trans>
        </SectionHeading>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-me-1.5 text-muted-foreground"
          aria-label={t`Refresh allowance`}
          disabled={refresh.pending}
          onClick={() => refresh.run(undefined)}
        >
          <RefreshCw className={refresh.pending ? "animate-spin" : undefined} />
        </Button>
      </div>
      <SettingsGroup>
        <div className="px-4 py-3">
          {plan.windows.length ? (
            <>
              <div className="grid grid-cols-2 gap-x-5 gap-y-3">
                {plan.windows.map((window) => (
                  <AllowanceWindow key={window.period} window={window} />
                ))}
              </div>
              {plan.status === "stale" ? (
                <p
                  className="mt-3 text-label text-muted-foreground"
                  data-testid="subscription-allowance-stale"
                >
                  <Trans>Showing last reading</Trans>
                </p>
              ) : null}
            </>
          ) : (
            <p
              className="text-body-sm text-muted-foreground"
              data-testid="subscription-allowance-unavailable"
            >
              <Trans>Allowance unavailable right now.</Trans>
            </p>
          )}
        </div>
      </SettingsGroup>
    </section>
  );
}
