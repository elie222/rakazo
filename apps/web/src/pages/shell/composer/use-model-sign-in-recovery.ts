import { useExpiredModelSignIn } from "@rakazo/chat-ui/hooks";
import { modelConnectionNames } from "@rakazo/contracts";
import { normalizeRunError } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../../lib/query/query";
import type { ModelSignInRecovery } from "./composer-error";

/** Finds the connection to sign in to again after a run failed on its expired sign-in. */
export function useModelSignInRecovery(
  runError: string | null,
  runId: string | null,
  openProvider: (provider: string) => void,
): ModelSignInRecovery | null {
  const queries = useSpaceQueries();
  const failedRunId = runError && normalizeRunError(runError).recovery === "signIn" ? runId : null;
  const enabled = failedRunId !== null;
  const credentials = useQuery({ ...queries.models.credentials.queryOptions(), enabled });
  const catalog = useQuery({ ...queries.models.list.queryOptions(), enabled }).data;
  const { expired, renewed } = useExpiredModelSignIn(credentials, failedRunId);
  if (!expired && !renewed) return null;
  return {
    name: expired
      ? modelConnectionNames(
          localizeModelEntry(
            catalog?.find((entry) => entry.provider === expired.provider) ?? {
              provider: expired.provider,
            },
          ),
          expired,
          credentials.data,
        ).connectionName
      : null,
    renewed,
    onSignIn: () => expired && openProvider(expired.provider),
  };
}
