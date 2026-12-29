import { useLingui } from "@lingui/react/macro";
import { isServerUnreachable } from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect, useRouter } from "expo-router";
import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import { View } from "react-native";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { selectedSpaceId, subscribeSpaceSelection } from "../api/api";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  settledSessionSnapshot,
  subscribeSessionGeneration,
} from "../api/session";
import { loadFailureKind } from "../api/user-error";
import { explicitSignInRoute } from "../auth/auth-routing";
import { hasSignedInBefore } from "../auth/returning-user";
import { useAppForeground } from "../platform/app-foreground";
import { reportMobileError } from "../platform/monitoring";
import { formRead, queryClient, rpcQuery } from "../query/query";
import { forgetReferrals, rememberReferral } from "./referral";

// Split the usual eight-second RPC budget across two attempts on a lost connection.
const accessRequest = { timeoutMs: 4_000 };
const accessRetry = {
  retry: (failures: number, error: Error) => failures === 0 && isServerUnreachable(error),
  retryDelay: 250,
};

export function useAppAccess() {
  useSyncExternalStore(subscribeSessionGeneration, currentSessionGeneration);
  // A session reads as signed out until its token is saved. Asking again once it is ready keeps
  // that answer from sending a signed-in user back to sign-in, which returns them here.
  const ready = useSyncExternalStore(subscribeSessionGeneration, currentReadySessionGeneration);
  const space = useSyncExternalStore(subscribeSpaceSelection, selectedSpaceId);
  const foreground = useAppForeground();
  const me = rpcQuery("me", undefined, undefined, accessRequest);
  const session = useQuery(
    {
      queryKey: [...me.queryKey, "access", ready],
      gcTime: 0,
      ...accessRetry,
      queryFn: async (context) => {
        const token = await settledSessionSnapshot();
        if (!token.ok) throw new Error("Session unavailable");
        if (!token.value) return (await hasSignedInBefore()) ? "sign-in" : "sign-up";
        try {
          const profile = await me.queryFn(context);
          // Share the live `me` payload with Inbox, Thread, and Settings so they skip a duplicate RPC.
          queryClient.setQueryData(me.queryKey, profile);
          return profile.billingEnabled ? "billing" : "self-hosted";
        } catch (error) {
          // Replace any prior approval so an offline retry cannot undo a rejection.
          if (isServerUnreachable(error)) throw error;
          return { error };
        }
      },
    },
    queryClient,
  );
  // Share the paywall's live read so a confirmed purchase unlocks the original route.
  const billing = useQuery(
    {
      ...formRead(rpcQuery("billing/status", undefined, undefined, accessRequest)),
      ...accessRetry,
      enabled: session.data === "billing",
    },
    queryClient,
  );
  const { refetch } = billing;
  useEffect(() => {
    if (foreground && session.data === "billing") void refetch({ cancelRefetch: false });
  }, [foreground, session.data, refetch, space]);
  useEffect(() => {
    if (session.data === "self-hosted") forgetReferrals();
    if (session.data === "billing" && billing.data) rememberReferral(space, billing.data.referral);
  }, [space, session.data, billing.data]);
  const rejection = typeof session.data === "object" ? session.data : null;
  const failed =
    rejection || (session.isError && (!session.data || !isServerUnreachable(session.error)))
      ? "session"
      : session.data === "billing" && billing.isError && !billing.data
        ? "billing"
        : null;
  const error = failed === "session" ? (session.error ?? rejection?.error) : billing.error;
  useEffect(() => {
    if (failed)
      reportMobileError(
        new Error(`Access check failed: ${failed} (${loadFailureKind(error)})`),
        "mobile.startup",
      );
  }, [failed, error]);
  const offline = failed ? isServerUnreachable(error) : false;
  const retry = failed === "session" ? session.refetch : billing.refetch;
  const billingAllowed =
    billing.data !== undefined && (billing.data.access || billing.data.funding === undefined);
  const billingLoaded = billing.data !== undefined;
  return useMemo(() => {
    if (failed)
      return {
        state: "error",
        failed,
        offline,
        retry,
      } as const;
    if (!session.data) return { state: "loading" } as const;
    if (session.data === "sign-in" || session.data === "sign-up")
      return { state: session.data } as const;
    if (session.data === "self-hosted") return { state: "allowed" } as const;
    if (!billingLoaded) return { state: "loading" } as const;
    return {
      state: billingAllowed ? "allowed" : "blocked",
    } as const;
  }, [failed, offline, retry, session.data, billingLoaded, billingAllowed]);
}

export const AppAccess = createContext<ReturnType<typeof useAppAccess>>({ state: "loading" });

export function AccessGate({ children, route }: { children: ReactNode; route: string }) {
  const access = useContext(AppAccess);
  const { t } = useLingui();
  const router = useRouter();
  const exempt = [
    "sign-in",
    "server",
    "pair",
    "invite",
    "paywall",
    "(settings)",
    "new-organization",
  ].includes(route);
  useFocusEffect(
    useCallback(() => {
      if (exempt) return;
      if (access.state === "blocked") router.push("/paywall");
      if (access.state === "sign-in") router.replace(explicitSignInRoute);
      if (access.state === "sign-up") router.replace("/sign-in");
    }, [access.state, exempt, router]),
  );
  if (exempt || access.state === "allowed") return children;
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
      {access.state === "error" ? (
        <LoadFailure
          centered
          message={
            access.offline
              ? t`Could not reach the server`
              : access.failed === "session"
                ? t`Could not load access`
                : t`Could not load billing`
          }
          actionLabel={t`Try again`}
          onRetry={() => void access.retry()}
        />
      ) : (
        <LoadingIndicator accessibilityLabel={t`Loading…`} />
      )}
    </View>
  );
}
