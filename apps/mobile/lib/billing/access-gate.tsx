import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect, useRouter } from "expo-router";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useSyncExternalStore } from "react";
import { View } from "react-native";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { selectedSpaceId, subscribeSpaceSelection } from "../api/api";
import {
  currentSessionGeneration,
  settledSessionSnapshot,
  subscribeSessionGeneration,
} from "../api/session";
import { explicitSignInRoute } from "../auth/auth-routing";
import { hasSignedInBefore } from "../auth/returning-user";
import { useAppForeground } from "../platform/app-foreground";
import { formRead, queryClient, rpcQuery } from "../query/query";
import { forgetReferrals, rememberReferral } from "./referral";

export function useAppAccess() {
  useSyncExternalStore(subscribeSessionGeneration, currentSessionGeneration);
  const space = useSyncExternalStore(subscribeSpaceSelection, selectedSpaceId);
  const foreground = useAppForeground();
  const me = rpcQuery("me");
  const session = useQuery(
    {
      queryKey: [...me.queryKey, "access"],
      gcTime: 0,
      queryFn: async (context) => {
        const token = await settledSessionSnapshot();
        if (!token.ok) throw new Error("Session unavailable");
        if (!token.value) return (await hasSignedInBefore()) ? "sign-in" : "sign-up";
        return (await me.queryFn(context)).billingEnabled ? "billing" : "self-hosted";
      },
    },
    queryClient,
  );
  // Share the paywall's live read so a confirmed purchase unlocks the original route.
  const billing = useQuery(
    {
      ...formRead(rpcQuery("billing/status")),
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
  if (session.isError) return { state: "error", retry: session.refetch } as const;
  if (!session.data) return { state: "loading" } as const;
  if (session.data === "sign-in" || session.data === "sign-up")
    return { state: session.data } as const;
  if (session.data === "self-hosted") return { state: "allowed" } as const;
  if (billing.isError && !billing.data) return { state: "error", retry: billing.refetch } as const;
  if (!billing.data) return { state: "loading" } as const;
  return {
    state: billing.data.access || billing.data.funding === undefined ? "allowed" : "blocked",
  } as const;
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
          message={t`Could not load billing`}
          actionLabel={t`Try again`}
          onRetry={() => void access.retry()}
        />
      ) : (
        <LoadingIndicator accessibilityLabel={t`Loading…`} />
      )}
    </View>
  );
}
