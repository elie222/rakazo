import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BillingStatus } from "@rakazo/contracts";
import { ownKeySubscriptionCents } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { formatBillingAmount } from "@rakazo/i18n/billing";
import { typeScale } from "@rakazo/ui-tokens";
import { useEffect, useState } from "react";
import type { ViewProps } from "react-native";
import { Alert, Platform, Text, View } from "react-native";
import { selectedSpaceId } from "../../lib/api/api";
import { useWebCheckout } from "../../lib/billing/store-billing";
import type { StoreOffer } from "../../lib/billing/store-purchase";
import { endStoreTrial, storeEndTrialOffer } from "../../lib/billing/store-purchase";
import { mobileTrialUpgradeMode } from "../../lib/cards/trial-upgrade";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";
import type { SaveSend } from "../../lib/query/query";
import { formRead, queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadCard } from "./ThreadCard";

/** Inline card prompting a trialing user to start their paid plan when media generation is blocked. */
export function TrialUpgradeCard({
  accessibilityActions,
  onAccessibilityAction,
}: {
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useLingui();
  const locale = useDateLocale();
  const tokens = useMobileTokens();
  const readOnly = useThreadReadOnly();
  const [space] = useState(() => selectedSpaceId() ?? undefined);
  const target: SettingsTarget | undefined = space ? { scope: "space", spaceId: space } : undefined;
  const statusRead = formRead(rpcQuery("billing/status", undefined, space));
  const statusQuery = useScreenQuery(statusRead);
  const status = statusQuery.data ?? null;
  const webCheckout = useWebCheckout();
  const [storeOffer, setStoreOffer] = useState<StoreOffer | null>(null);

  const interval = status?.byokInterval === "year" ? "year" : "month";
  const canEndStoreTrial =
    !readOnly &&
    Platform.OS === "android" &&
    status?.canManage === true &&
    status.storeManaged === true &&
    status.state === "trialing" &&
    !status.cancelAtPeriodEnd;

  useEffect(() => {
    if (!canEndStoreTrial) {
      setStoreOffer(null);
      return;
    }
    let active = true;
    void storeEndTrialOffer(interval)
      .then((offer) => {
        if (active) setStoreOffer(offer);
      })
      .catch(() => {
        if (active) setStoreOffer(null);
      });
    return () => {
      active = false;
    };
  }, [canEndStoreTrial, interval]);

  type Work = (send: SaveSend) => Promise<BillingStatus | undefined>;
  const change = useSave({
    target,
    save: async (work: Work, send) => {
      const next = await work(send);
      if (next) await writeSaved(queryClient, statusRead.queryKey, () => next);
    },
    onFailed: (error) =>
      Alert.alert(
        (error as { status?: number }).status === 402
          ? t`Your card was not charged`
          : t`Could not update billing`,
      ),
  });

  const mode = mobileTrialUpgradeMode({
    platform: Platform.OS,
    readOnly,
    webCheckout,
    status,
    storeOffer,
  });
  const endPlayTrial = mode === "play_end_trial";
  const canStartNow = mode === "web_end_trial" || endPlayTrial;
  const ownKeyCents = status ? ownKeySubscriptionCents(status) : null;
  const usd = (cents: number) => formatBillingAmount(cents, "usd", locale);

  return (
    <ThreadCard
      sizing="thread"
      surface="card"
      bordered
      gap={10}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
    >
      {mode === "active" ? (
        <View style={{ alignItems: "center", flexDirection: "row", gap: 6 }}>
          <NativeSymbol
            ios="checkmark"
            android="checkmark"
            size={16}
            color={tokens.mutedForeground}
          />
          <Text style={{ color: tokens.mutedForeground, ...typeScale.body }}>
            {t`Plan started`}
          </Text>
        </View>
      ) : (
        <>
          <Text style={{ color: tokens.foreground, ...typeScale.body }}>
            {mode === "ios_store_wait"
              ? t`Image and video generation starts when your trial ends.`
              : t`Image and video generation starts with the paid plan.`}
          </Text>
          {canStartNow ? (
            <NativeActionButton
              label={t`Start plan now`}
              busy={change.pending}
              disabled={change.pending}
              onPress={() =>
                Alert.alert(
                  t`Start your plan now?`,
                  endPlayTrial && storeOffer
                    ? t`Your trial ends and Google Play charges ${ph({ price: storeOffer.price })} today.`
                    : ownKeyCents
                      ? t`Your trial ends and your card is charged ${ph({ price: usd(ownKeyCents) })} today.`
                      : t`Your trial ends and your card is charged today.`,
                  [
                    { text: t`Cancel`, style: "cancel" },
                    {
                      text: t`Start plan`,
                      onPress: () =>
                        change.run(
                          endPlayTrial && storeOffer
                            ? async (send) => (await endStoreTrial(storeOffer, send)) ?? undefined
                            : (send) => send("billing/endTrial", undefined),
                        ),
                    },
                  ],
                )
              }
            />
          ) : mode === "owner_required" ? (
            <Text style={{ color: tokens.mutedForeground, ...typeScale.caption }}>
              {t`Ask your workspace owner to start the paid plan.`}
            </Text>
          ) : null}
        </>
      )}
    </ThreadCard>
  );
}
