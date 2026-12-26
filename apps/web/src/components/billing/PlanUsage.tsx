import { Trans, useLingui } from "@lingui/react/macro";
import type { BillingStatus, PlanLimits, PlanLimitWindow } from "@rakazo/contracts";
import {
  modelCreditsUsd,
  planUsagePercent,
  planWindowRemainingPercent,
  usdToCredits,
} from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { formatCredits, formatResetWait } from "@rakazo/i18n/billing";
import { Button, Progress } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { Suspense } from "react";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SettingsGroup } from "../settings/SettingsRows";
import { useBilling } from "./SubscriptionGate";

const ProviderMark = lazyComponent(() => import("./ProviderMark").then((m) => m.ProviderMark));

const PLAN_LIMITS_INPUT = { includeUnavailable: true } as const;

/** Shared by the account menu and Settings > Usage; the server caches provider reads. */
export function usePlanUsage() {
  const queries = useSpaceQueries();
  const { status } = useBilling();
  const { data } = useQuery({
    ...queries.usage.limits.queryOptions({ input: PLAN_LIMITS_INPUT }),
    staleTime: 60_000,
  });
  const plans = data ?? [];
  const planUsage = status?.planUsage;
  // A monthly plan shows how much of it is used; dollars stay for balances without one.
  return {
    plans,
    planUsage,
    planEnding: status?.cancelAtPeriodEnd === true,
    creditsUsd: planUsage ? null : modelCreditsUsd(status),
    media: status?.media,
  };
}

/** What the account menu shows beside Usage, or null when there is nothing to watch. */
export function useUsageHint() {
  const { t, i18n } = useLingui();
  const { plans, planUsage, creditsUsd } = usePlanUsage();
  if (planUsage) return t`${Math.round(planUsage.usedPercent)}% used`;
  if (plans.some((plan) => plan.windows.length)) return <ProviderAllowances plans={plans} />;
  if (creditsUsd !== null) return t`${formatCredits(usdToCredits(creditsUsd), i18n.locale)} left`;
  return null;
}

/** Show each provider once, even when the member has several sign-ins. */
export function ProviderAllowances({ plans }: { plans: readonly PlanLimits[] }) {
  const { t } = useLingui();
  const names = new Set(plans.filter((plan) => plan.windows.length).map((plan) => plan.name));
  return (
    <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      {Array.from(names, (name) => {
        const used = planUsagePercent(plans.filter((plan) => plan.name === name));
        if (used === null) return null;
        const left = t`${Math.round(Math.max(0, 100 - used))}% left`;
        return (
          <span key={name} title={`${name} ${left}`} className="inline-flex items-center gap-1">
            <Suspense fallback={<span aria-hidden="true" className="size-4" />}>
              <ProviderMark name={name} />
            </Suspense>
            <span className="sr-only">{name} </span>
            {left}
          </span>
        );
      })}
    </span>
  );
}

function WindowUsage({ window }: { window: PlanLimitWindow }) {
  const { t } = useLingui();
  const label = { session: t`Session`, week: t`Weekly`, month: t`Monthly` }[window.period];
  const remaining = Math.round(planWindowRemainingPercent(window));
  const low = remaining <= 10;
  const reset = formatResetWait(window.resetsAt);
  return (
    <div className="min-w-0">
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

function PlanLimitsCard({ plan }: { plan: PlanLimits }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const refresh = useSave({
    failed: t`Could not refresh allowance`,
    save: async (_input: undefined, rpc) => {
      const next = await rpc.usage.limits({
        refresh: true,
        credentialId: plan.credentialId,
        ...PLAN_LIMITS_INPUT,
      });
      await writeSaved(
        queryClient,
        queries.usage.limits.queryKey({ input: PLAN_LIMITS_INPUT }),
        () => next,
      );
    },
  });
  return (
    <div data-testid="plan-limits" className="px-4 py-3">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="text-body font-medium text-foreground">{plan.name}</span>
          {plan.label !== plan.name ? (
            <span className="min-w-0 truncate text-body-sm text-muted-foreground">
              {plan.label}
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-me-1.5 shrink-0 text-muted-foreground"
          aria-label={t`Refresh ${plan.name} allowance`}
          disabled={refresh.pending}
          onClick={() => refresh.run(undefined)}
        >
          <RefreshCw className={refresh.pending ? "animate-spin" : undefined} />
        </Button>
      </div>
      {plan.windows.length ? (
        <>
          <div className="grid grid-cols-2 gap-x-5 gap-y-3">
            {plan.windows.map((window) => (
              <WindowUsage key={window.period} window={window} />
            ))}
          </div>
          {plan.status === "stale" ? (
            <p className="mt-2.5 text-label text-muted-foreground" data-testid="plan-limits-stale">
              <Trans>Showing last reading</Trans>
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-body-sm text-muted-foreground" data-testid="plan-limits-unavailable">
          <Trans>Allowance unavailable right now.</Trans>
        </p>
      )}
    </div>
  );
}

/** How much of this month's included AI usage is used, and when it resets or, renewal off, ends. */
export function IncludedUsageMeter({
  usage,
  ending,
}: {
  usage: NonNullable<BillingStatus["planUsage"]>;
  ending: boolean;
}) {
  const { t, i18n } = useLingui();
  const used = Math.round(usage.usedPercent);
  const high = used >= 90;
  const reset = formatResetWait(usage.resetsAt);
  const resetText = reset ? (ending ? t`Ends in ${reset}` : t`Resets in ${reset}`) : null;
  const extraCredits = usage.extraCredits ?? (usage.extraUsd ? usdToCredits(usage.extraUsd) : 0);
  const extraText = extraCredits > 0 ? t`${formatCredits(extraCredits, i18n.locale)} extra` : null;
  return (
    <div data-testid="included-usage">
      <p className="text-body text-foreground">{t`${used}% of this month's usage used`}</p>
      <Progress
        value={used}
        aria-label={t`AI usage this month`}
        className={
          high
            ? "mt-2 [&_[data-slot=progress-indicator]]:bg-warning"
            : "mt-2 [&_[data-slot=progress-indicator]]:bg-link"
        }
      />
      {resetText || extraText ? (
        <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-body-sm text-muted-foreground">
          {resetText ? <span>{resetText}</span> : null}
          {extraText ? <span className="tabular-nums">{extraText}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Each subscription's allowances and the credit balance; the caller frames them. */
export function PlanUsageRows() {
  const { t, i18n } = useLingui();
  const { plans, planUsage, planEnding, creditsUsd, media } = usePlanUsage();
  const mediaLeftPercent = media
    ? Math.max(0, Math.min(100, Math.round((media.leftCents / media.limitCents) * 100)))
    : null;
  return (
    <div className="divide-y divide-border">
      {planUsage ? (
        <div className="px-4 py-3">
          <IncludedUsageMeter usage={planUsage} ending={planEnding} />
        </div>
      ) : null}
      {plans.map((plan) => (
        <PlanLimitsCard key={plan.credentialId} plan={plan} />
      ))}
      {creditsUsd !== null ? (
        <div
          data-testid="credit-balance"
          className="flex items-baseline justify-between gap-3 px-4 py-3"
        >
          <span className="text-body font-medium text-foreground">{t`Credits`}</span>
          <span className="text-body tabular-nums text-foreground">
            {t`${formatCredits(usdToCredits(creditsUsd), i18n.locale)} left`}
          </span>
        </div>
      ) : null}
      {mediaLeftPercent !== null ? (
        <div
          data-testid="media-balance"
          className="flex items-baseline justify-between gap-3 px-4 py-3"
        >
          <span className="text-body font-medium text-foreground">{t`Images and video`}</span>
          <span className="text-body tabular-nums text-foreground">
            {t`${mediaLeftPercent}% left`}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** Settings > Usage; renders nothing for a member with no subscription or credits. */
export function PlanUsage() {
  const { plans, planUsage, creditsUsd, media } = usePlanUsage();
  if (!plans.length && !planUsage && creditsUsd === null && !media) return null;
  return (
    <SettingsGroup className="mb-3">
      <PlanUsageRows />
    </SettingsGroup>
  );
}
