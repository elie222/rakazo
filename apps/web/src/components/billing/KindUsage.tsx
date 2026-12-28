import { useLingui } from "@lingui/react/macro";
import type { BillingStatus } from "@rakazo/contracts";
import { kindUsageRows } from "@rakazo/i18n/billing";
import { Progress } from "@rakazo/ui-web";

/**
 * Spend this period by kind and what is left of each limited kind, one row each; the caller
 * frames and divides them.
 */
export function KindUsageRows({ usage }: { usage: NonNullable<BillingStatus["kindUsage"]> }) {
  const { i18n } = useLingui();
  return (
    <>
      {kindUsageRows(usage, i18n.locale || "en").map((row) => (
        <div key={row.kind} data-testid="kind-usage" className="px-4 py-3">
          <div className="flex items-baseline justify-between gap-3 text-body">
            <span className="truncate font-medium text-foreground">{row.label}</span>
            <span className="shrink-0 tabular-nums text-foreground">{row.used}</span>
          </div>
          {row.limit ? (
            <>
              <Progress
                value={row.limit.leftPercent}
                aria-label={row.label}
                className={
                  row.limit.leftPercent <= 10
                    ? "mt-1.5 [&_[data-slot=progress-indicator]]:bg-warning"
                    : "mt-1.5 [&_[data-slot=progress-indicator]]:bg-link"
                }
              />
              <p className="mt-1.5 text-label tabular-nums text-muted-foreground">
                {row.limit.text}
              </p>
            </>
          ) : null}
        </div>
      ))}
    </>
  );
}
