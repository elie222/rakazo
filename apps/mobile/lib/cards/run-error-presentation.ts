import { t } from "@lingui/core/macro";
import type { computerHoursOut } from "@rakazo/contracts";
import type { normalizeRunError, RunErrorRecovery } from "@rakazo/core";

/** The label of the one action that fixes the failure; transient failures have none. */
export function runErrorActionLabel(
  error: { recovery?: RunErrorRecovery; kind?: string },
  connectionAuthKind?: string,
) {
  if (error.recovery === "model") return t`Change model`;
  if (error.recovery === "signIn") return t`Sign in again`;
  if (error.recovery === "connection") {
    if (error.kind === "auth") {
      return connectionAuthKind === "oauth" ? t`Sign in again` : t`Replace key`;
    }
    return t`Add model`;
  }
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

/**
 * Why a reply ran out of computer time, and the billing action that gives it more. Computer time
 * is paid for out of the plan's credits along with everything else, so where those ran out the
 * copy names them instead of claiming computer hours were used up.
 */
export function computerHoursOutCopy(reason: ReturnType<typeof computerHoursOut>) {
  switch (reason) {
    case "trial":
      return {
        summary: t`Your trial's computer hours are used up.`,
        action: t`Start plan now`,
      };
    case "cancelled_trial":
      return { summary: t`Cancelled trials have no computer hours.`, action: t`Renew plan` };
    case "credits":
      return {
        summary: t`You're out of Rakazo credits, which pay for computer time.`,
        action: t`Add credits`,
      };
    case "credits_plan":
      return {
        summary: t`You're out of this month's included usage, which pays for computer time.`,
        action: t`Manage billing`,
      };
    default:
      return { summary: t`This month's computer hours are used up.`, action: t`Upgrade` };
  }
}
