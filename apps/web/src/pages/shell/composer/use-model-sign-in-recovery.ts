import { useExpiredModelSignIn, useExpiringModelSignIn } from "@rakazo/chat-ui/hooks";
import { modelConnectionNames } from "@rakazo/contracts";
import { daysUntilSignInExpiry, normalizeRunError } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../../lib/query/query";
import type { ModelSignInRecovery } from "./composer-error";

/**
 * Finds the connection to sign in to again after a run failed on an expired sign-in,
 * and surfaces any active subscription sign-in nearing expiry.
 */
export function useModelSignInRecovery(
  runError: string | null,
  runId: string | null,
  openProvider: (provider: string) => void,
): ModelSignInRecovery | null {
  const queries = useSpaceQueries();
  const failedRunId = runError && normalizeRunError(runError).recovery === "signIn" ? runId : null;
  const credentials = useQuery(queries.models.credentials.queryOptions());
  const { expired, renewed } = useExpiredModelSignIn(credentials, failedRunId);
  const { expiring, dismiss } = useExpiringModelSignIn(credentials.data);
  const needsCatalog = Boolean(expired || expiring);
  const catalog = useQuery({ ...queries.models.list.queryOptions(), enabled: needsCatalog }).data;
  if (!expired && !renewed && !expiring) return null;
  const nameOf = (entry: NonNullable<typeof expired>) =>
    modelConnectionNames(
      localizeModelEntry(
        catalog?.find((item) => item.provider === entry.provider) ?? { provider: entry.provider },
      ),
      entry,
      credentials.data,
    ).connectionName;
  return {
    name: expired ? nameOf(expired) : null,
    renewed,
    onSignIn: () => expired && openProvider(expired.provider),
    expiring: expiring?.signInExpiresAt
      ? {
          name: nameOf(expiring),
          days: daysUntilSignInExpiry(expiring.signInExpiresAt),
          onSignIn: () => openProvider(expiring.provider),
          onDismiss: dismiss,
        }
      : null,
  };
}
