import { t } from "@lingui/core/macro";
import type { computerHoursOut } from "@rakazo/contracts";
import type { normalizeRunError, RunErrorRecovery } from "@rakazo/core";

/** The label of the one action that fixes the failure; transient failures have none. */
export function runErrorActionLabel(error: { recovery?: RunErrorRecovery; kind?: string }) {
  if (error.recovery === "model") return t`Change model`;
  if (error.recovery === "signIn") return t`Sign in again`;
  if (error.recovery === "connection") return error.kind === "auth" ? t`Replace key` : t`Add model`;
  return null;
}

/**
 * The technical details shown for a failure the shared classifier already parsed. Only
 * human-readable fields leave this boundary; Copy keeps the original diagnostic.
 */
export function runErrorDiagnostic(
  error: Pick<
    ReturnType<typeof normalizeRunError>,
    "details" | "status" | "providerMessage" | "period" | "resetAt"
  >,
  locale: string,
) {
  return {
    status: error.status === undefined ? undefined : String(error.status),
    message: readable(error.providerMessage ?? error.details),
    limit: error.period === "none" ? undefined : error.period,
    resets:
      error.resetAt === undefined
        ? undefined
        : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
            error.resetAt,
          ),
  };
}

function readable(value: string) {
  return value.replace(/[{}[\]"“”]/g, "").trim();
}

/** Why computers ran out of hours, and the billing action that gives them more. */
export function computerHoursOutCopy(reason: ReturnType<typeof computerHoursOut>) {
  switch (reason) {
    case "trial":
      return {
        summary: t`Your trial's computer hours are used up.`,
        action: t`Start plan now`,
      };
    case "cancelled_trial":
      return { summary: t`Cancelled trials have no computer hours.`, action: t`Renew plan` };
    default:
      return { summary: t`This month's computer hours are used up.`, action: t`Upgrade` };
  }
}
