import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useExpiredModelSignIn } from "@rakazo/chat-ui/hooks";
import { modelConnectionNames } from "@rakazo/contracts";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useRouter } from "expo-router";
import { rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";
import { ACCOUNT_SETTINGS } from "../query/settings-target";
import { openModelConnection } from "./model-connection-request";

/** Names the connection whose expired sign-in failed the run, and opens it to sign in again. */
export function useModelSignIn(failedRunId: string | null) {
  const { t } = useLingui();
  const router = useRouter();
  const enabled = { enabled: failedRunId !== null };
  const credentials = useScreenQuery(rpcQuery("models/credentials"), enabled);
  const catalog = useScreenQuery(rpcQuery("models/list"), { ...enabled, onFocus: false }).data;
  const { expired, renewed } = useExpiredModelSignIn(credentials, failedRunId);
  if (renewed) return { renewed, summary: t`You're signed in again.` };
  if (!expired) return { renewed };
  const { connectionName: name } = modelConnectionNames(
    localizeModelEntry(
      catalog?.find((entry) => entry.provider === expired.provider) ?? {
        provider: expired.provider,
      },
    ),
    expired,
    credentials.data,
  );
  return {
    renewed,
    summary: t`Your ${ph({ name })} sign-in expired.`,
    open: () => {
      const requestId = openModelConnection({
        provider: expired.provider,
        credentialId: expired.id,
        makeDefault: false,
        target: ACCOUNT_SETTINGS,
        // Signing in returns to the chat, where the reply can run again.
        onSaved: () => void credentials.refetch(),
      });
      router.push({ pathname: "/model-connection", params: { requestId } });
    },
  };
}
