import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useExpiredModelSignIn, useExpiringModelSignIn } from "@rakazo/chat-ui/hooks";
import { modelConnectionNames } from "@rakazo/contracts";
import { daysUntilSignInExpiry } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useRouter } from "expo-router";
import { rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";
import { ACCOUNT_SETTINGS } from "../query/settings-target";
import { openModelConnection } from "./model-connection-request";

/**
 * Names the connection whose expired sign-in failed the run, and surfaces any active
 * subscription sign-in nearing expiry with a direct path to sign in again.
 */
export function useModelSignIn(failedRunId: string | null) {
  const { t } = useLingui();
  const router = useRouter();
  const credentials = useScreenQuery(rpcQuery("models/credentials"));
  const { expired, renewed } = useExpiredModelSignIn(credentials, failedRunId);
  const { expiring, dismiss } = useExpiringModelSignIn(credentials.data);
  const needsCatalog = Boolean(expired || expiring);
  const catalog = useScreenQuery(rpcQuery("models/list"), {
    enabled: needsCatalog,
    onFocus: false,
  }).data;

  const nameOf = (entry: NonNullable<typeof expired>) =>
    modelConnectionNames(
      localizeModelEntry(
        catalog?.find((item) => item.provider === entry.provider) ?? { provider: entry.provider },
      ),
      entry,
      credentials.data,
    ).connectionName;

  const openFor = (entry: NonNullable<typeof expired>) => () => {
    const requestId = openModelConnection({
      provider: entry.provider,
      credentialId: entry.id,
      makeDefault: false,
      target: ACCOUNT_SETTINGS,
      // Signing in returns to the chat, where the reply can run again.
      onSaved: () => void credentials.refetch(),
    });
    router.push({ pathname: "/model-connection", params: { requestId } });
  };

  const expiringNotice = expiring?.signInExpiresAt
    ? (() => {
        const name = nameOf(expiring);
        const days = daysUntilSignInExpiry(expiring.signInExpiresAt);
        const summary =
          days <= 0
            ? t`Your ${ph({ name })} sign-in ends today.`
            : days === 1
              ? t`Your ${ph({ name })} sign-in ends tomorrow.`
              : t`Your ${ph({ name })} sign-in ends in ${ph({ days })} days.`;
        return { summary, open: openFor(expiring), dismiss };
      })()
    : null;

  if (renewed) return { renewed, summary: t`You're signed in again.`, expiring: null };
  if (!expired) return { renewed, expiring: expiringNotice };
  const name = nameOf(expired);
  return {
    renewed,
    summary: t`Your ${ph({ name })} sign-in expired.`,
    open: openFor(expired),
    expiring: null,
  };
}
