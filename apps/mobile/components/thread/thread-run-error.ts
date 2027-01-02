import { useDismissOnModelChange } from "@rakazo/chat-ui/hooks";
import { computerHoursOut } from "@rakazo/contracts";
import {
  activeModelCredential,
  canRetryRun,
  effectiveBotModelKey,
  runErrorOffersModelFallback,
  runErrorOffersRetry,
} from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import type { MobileSnapshot } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { useWebCheckout } from "../../lib/billing/store-billing";
import { computerHoursOutCopy, runErrorActionLabel } from "../../lib/cards/run-error-presentation";
import { openModelConnection } from "../../lib/models/model-connection-request";
import { openModelSettings } from "../../lib/models/model-settings";
import { useModelSignIn } from "../../lib/models/model-sign-in";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { useRunError } from "../cards/run-error-sheet";

/** The chat's failed run: its error, the recovery action, retry, and whether its details are open. */
export function useThreadRunError(
  run: MobileSnapshot["run"] | undefined,
  thread: {
    botId?: string;
    sideThreadId?: string;
    groupId?: string;
    userId: string;
    isCurrentTarget: (botId?: string, groupId?: string) => boolean;
  },
) {
  const { botId } = thread;
  const router = useRouter();
  const webCheckout = useWebCheckout();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [hiddenRunId, setHiddenRunId] = useState<string | null>(null);
  const runError = run?.status === "failed" && hiddenRunId !== run.id ? (run.error ?? null) : null;
  const classified = useRunError(runError, false);
  const failedRunId = runError ? run?.id : null;
  const failedRunIdRef = useRef(failedRunId);
  failedRunIdRef.current = failedRunId;
  useEffect(() => setDetailsOpen(false), [failedRunId]);
  const hasBotFailure = Boolean(failedRunId && !thread.groupId && botId);
  const bots = useQuery({ ...rpcQuery("bots/list"), enabled: hasBotFailure }, queryClient).data;
  const me = useQuery({ ...rpcQuery("me"), enabled: hasBotFailure }, queryClient).data;
  const activeBot = botId ? bots?.find((bot) => bot.id === botId) : undefined;
  const activeModelKey = thread.groupId ? "" : effectiveBotModelKey(activeBot, me);
  useDismissOnModelChange({
    botId: thread.groupId ? undefined : botId,
    runId: failedRunId ?? null,
    modelKey: activeModelKey,
    shouldDismiss: Boolean(classified && runErrorOffersModelFallback(classified)),
    onDismiss: () => {
      if (failedRunId) setHiddenRunId(failedRunId);
    },
  });
  const needsPlan = classified?.recovery === "plan";
  const asksBilling = needsPlan && Boolean(failedRunId);
  const billingQuery = useQuery(
    { ...rpcQuery("billing/status"), enabled: asksBilling },
    queryClient,
  );
  const { refetch } = billingQuery;
  // Each failed run reads the plan again, since it may have changed since the last one.
  useEffect(() => {
    if (asksBilling) void refetch({ cancelRefetch: false });
  }, [asksBilling, failedRunId, refetch]);
  const billing = billingQuery.data ?? null;
  const hoursOut = needsPlan && billing ? computerHoursOutCopy(computerHoursOut(billing)) : null;
  const signIn = useModelSignIn(
    // Only the run's owner can renew the sign-in it used.
    classified?.recovery === "signIn" && run?.userId === thread.userId ? run.id : null,
  );
  const credentials = useQuery(
    {
      ...rpcQuery("models/credentials"),
      enabled: Boolean(failedRunId && !thread.groupId && classified?.recovery === "connection"),
    },
    queryClient,
  ).data;
  const activeCredential = thread.groupId
    ? null
    : activeModelCredential({ bot: activeBot, me, credentials });
  const summary = signIn.summary ?? hoursOut?.summary;
  const normalizedRunError = classified && summary ? { ...classified, summary } : classified;
  const label = needsPlan
    ? billing?.canManage && webCheckout
      ? (hoursOut?.action ?? null)
      : null
    : normalizedRunError && !signIn.renewed
      ? runErrorActionLabel(normalizedRunError, activeCredential?.authKind)
      : null;
  const runBotId = run?.botId ?? botId;
  const runErrorAction = label
    ? {
        label,
        onPress: () => {
          setDetailsOpen(false);
          if (needsPlan) router.push("/billing");
          else if (signIn.open) signIn.open();
          else if (
            normalizedRunError?.recovery === "connection" &&
            (normalizedRunError.kind === "auth" || normalizedRunError.kind === "key") &&
            activeCredential
          ) {
            const requestId = openModelConnection({
              provider: activeCredential.provider,
              credentialId: activeCredential.id,
              makeDefault: false,
              target: ACCOUNT_SETTINGS,
            });
            router.push({ pathname: "/model-connection", params: { requestId } });
          } else if (normalizedRunError?.recovery === "model" && runBotId)
            router.push({ pathname: "/bot-settings", params: { botId: runBotId, focus: "model" } });
          // Without a bot to change, the model settings pick the default model instead.
          else openModelSettings();
        },
      }
    : null;
  const retrySave = useSave({
    save: (input: { botId?: string; groupId?: string; runId: string }, send) =>
      send("threads/retry", {
        ...(input.groupId
          ? { groupId: input.groupId }
          : { botId: input.botId!, sideThreadId: thread.sideThreadId }),
        runId: input.runId,
      }),
    onSaved: (_, input) => setHiddenRunId(input.runId),
    onFailed: (error, input) => {
      if (
        thread.isCurrentTarget(input.botId, input.groupId) &&
        failedRunIdRef.current === input.runId
      ) {
        Alert.alert(errorText(error));
      }
    },
  });
  const { groupId } = thread;
  const retryingOther = retrySave.pending && retrySave.input?.runId !== run?.id;
  const retry =
    runError &&
    run &&
    !retryingOther &&
    normalizedRunError &&
    (signIn.renewed || runErrorOffersRetry(normalizedRunError)) &&
    canRetryRun(run, thread.userId) &&
    (botId || groupId)
      ? {
          busy: retrySave.pending && retrySave.input?.runId === run.id,
          onPress: () => retrySave.run({ botId, groupId, runId: run.id }),
        }
      : null;
  const expiringSignIn = !normalizedRunError ? signIn.expiring : null;
  return {
    runError,
    normalizedRunError,
    runErrorAction,
    expiringSignIn,
    retry,
    detailsOpen,
    setDetailsOpen,
  };
}
