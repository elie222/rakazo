import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BillingStatus, ByokInterval, ModelCreditAmount } from "@rakazo/contracts";
import {
  AI_PRIVACY_URL,
  DEFAULT_MONTHLY_CREDIT_AMOUNT,
  ModelCreditAmountSchema,
  offeredCreditAmounts,
  paymentOverdue,
  SELF_HOST_URL,
} from "@rakazo/contracts";
import { canDeleteOrganization } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { formatBillingAmount, planUsageLabel } from "@rakazo/i18n/billing";
import { botColors, botEyeColor, typeScale } from "@rakazo/ui-tokens";
import { useLocalSearchParams, useRouter } from "expo-router";
import type { ComponentProps, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BotAvatar } from "../components/bots/bot-avatar";
import { useOrganizationMenuAction } from "../components/inbox/organization-menu";
import { GlassIconButton } from "../components/native/glass-icon-button";
import { NativeActionButton } from "../components/native/native-action-button";
import { NativeSegmentedControl } from "../components/native/native-segmented-control";
import { NativeSymbol } from "../components/native/native-symbol";
import { useAccountDeletion } from "../components/settings/account-deletion";
import { LoadFailure } from "../components/ui/load-failure";
import { LoadingIndicator } from "../components/ui/loading-indicator";
import { errorText } from "../lib/api/user-error";
import { translucentColor } from "../lib/appearance/color";
import { signOut } from "../lib/auth/api-auth";
import { replaceWithSignIn } from "../lib/auth/auth-routing";
import type { Plan } from "../lib/billing/billing";
import {
  currentPlan,
  openBillingPage,
  ownKeyOffer,
  planEndsAt,
  purchaseCompleted,
  setPaywallShown,
  subscribedPlan,
} from "../lib/billing/billing";
import { offersStorePlan, useWebCheckout } from "../lib/billing/store-billing";
import { buyStorePlan, restoreStorePlan, storeOffers } from "../lib/billing/store-purchase";
import { endCallBeforeSessionEnd } from "../lib/calls/call-session";
import { useDateLocale } from "../lib/i18n/i18n";
import { FORM_COLUMN_WIDTH } from "../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../lib/layout/content-bottom-inset";
import { useSideInsets } from "../lib/layout/side-insets";
import { useMobileTokens } from "../lib/native/native";
import { openExternalUrl } from "../lib/platform/open-url";
import { formRead, queryClient, rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";
import {
  activeOrganization,
  organizationSwitchActions,
  useOrganizations,
} from "../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../lib/thread/send/unsent-send-warning";

type SymbolName = ComponentProps<typeof NativeSymbol>["android"];

/** The free offer set up on the store products. */
const STORE_TRIAL_DAYS = 7;
const TERMS_URL = "https://rakazo.com/terms/";

// Bots carry the app's only colour, so the paywall's colour is a small crew of them.
const CREW = [
  { color: botColors[4], shape: 1, size: 40 },
  { color: botColors[0], shape: 3, size: 52 },
  { color: botColors[1], shape: 0, size: 64 },
  { color: botColors[3], shape: 2, size: 52 },
  { color: botColors[6], shape: 4, size: 40 },
];

/**
 * The plan choice. Shown over the app until the organization can run bots, and from Billing
 * (`?dismissible=1`) to pick a plan without leaving what was open.
 */
export default function Paywall() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const tokens = useMobileTokens();
  const insets = useSafeAreaInsets();
  const contentBottomInset = useContentBottomInset();
  const router = useRouter();
  const dismissible = useLocalSearchParams<{ dismissible?: string }>().dismissible === "1";
  const [plan, setPlan] = useState<Plan>("byok");
  const [amount, setAmount] = useState<ModelCreditAmount>(DEFAULT_MONTHLY_CREDIT_AMOUNT);
  const [interval, setByokInterval] = useState<ByokInterval>("month");
  const webCheckout = useWebCheckout();
  const leaving = useRef(false);
  const deletion = useAccountDeletion();
  const organizations = useOrganizations(!dismissible).data;
  const organizationAction = useOrganizationMenuAction(organizations);
  const active = activeOrganization(organizations);
  const deletableOrganization =
    active && canDeleteOrganization(organizations?.organizations ?? [], active) ? active : null;

  useEffect(() => {
    if (deletion.error) Alert.alert(deletion.error);
  }, [deletion.error]);
  const [started, setStarted] = useState<Plan | null>(null);
  const planPicked = useRef(false);

  useEffect(() => {
    setPaywallShown(true);
    return () => setPaywallShown(false);
  }, []);

  // Android's back button would otherwise leave the paywall for an app that cannot run.
  useEffect(() => {
    if (dismissible) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => subscription.remove();
  }, [dismissible]);

  // Older binaries finish checkout in Safari, so this reads again when the app comes back.
  const statusRead = formRead(rpcQuery("billing/status"));
  const statusQuery = useScreenQuery(statusRead);
  const status = (statusQuery.isFetchedAfterMount && statusQuery.data) || null;
  const loadFailed = Boolean(statusQuery.error) && !statusQuery.isFetching;
  const { refetch } = statusQuery;
  const load = () => void refetch();
  useEffect(() => {
    if (!status) return;
    // Changing plans from Billing starts on the plan the organization is not on yet.
    if (!planPicked.current) {
      planPicked.current = true;
      if (
        webCheckout &&
        dismissible &&
        currentPlan(status) === "byok" &&
        !status.byokFreeUntil &&
        status.creditPurchasesEnabled !== false
      )
        setPlan("credits");
    }
    // Only the required paywall gives way once access lands (e.g. a Safari checkout);
    // from Billing, an organization that already has access is here to change plans.
    if (status.access && !dismissible)
      setStarted((current) => current ?? (status.funding === "credits" ? "credits" : "byok"));
  }, [status, dismissible, webCheckout]);

  const sellsInStore = offersStorePlan(status);
  const trialAvailable = Boolean(status?.trialAvailable);
  const offers = useScreenQuery(
    {
      queryKey: ["store-offers", trialAvailable],
      queryFn: () => storeOffers(trialAvailable),
      gcTime: 0,
    },
    { enabled: sellsInStore },
  );
  const storeOffer = sellsInStore ? offers.data : null;
  // The store's prices replace the web ones only where web checkout is not allowed.
  const store = webCheckout ? null : storeOffer;
  const checkout = useSave({
    save: async (
      input: {
        before: BillingStatus;
        plan: Plan;
        amount: ModelCreditAmount;
        interval: ByokInterval;
        via: "web" | "store" | "restore";
      },
      send,
    ) => {
      const { before, plan, amount, interval, via } = input;
      if (via !== "web") {
        if (!storeOffer) return before;
        const next =
          via === "restore"
            ? await restoreStorePlan(send)
            : await buyStorePlan(storeOffer[interval], send);
        if (!next) return before;
        await writeSaved(queryClient, statusRead.queryKey, () => next);
        return next;
      }
      const { url } =
        plan === "credits"
          ? await send("billing/purchaseCredits", {
              amountCents: amount,
              monthly: true,
              client: "mobile",
            })
          : before.byokFreeUntil
            ? await send("billing/checkout", { client: "mobile", interval })
            : await send("billing/selectFunding", { funding: "byok", client: "mobile", interval });
      const next = url
        ? await openBillingPage(url, send)
        : await send("billing/refresh", undefined);
      await writeSaved(queryClient, statusRead.queryKey, () => next);
      return next;
    },
    onSaved: (next, input) => {
      if (purchaseCompleted(input.before, next)) setStarted(input.plan);
      else if (input.via === "restore") Alert.alert(t`No subscription found`);
    },
    onFailed: (err) => Alert.alert(errorText(err, t`Could not open billing`)),
  });
  const pending = checkout.pending;
  const portal = useSave({
    save: async (_, send) => {
      const { url } = await send("billing/portal", { client: "mobile" });
      const next = await openBillingPage(url, send);
      await writeSaved(queryClient, statusRead.queryKey, () => next);
      return next;
    },
    onFailed: (err) => Alert.alert(errorText(err, t`Could not open billing`)),
  });

  function choose(via: "web" | "store" | "restore") {
    if (status) checkout.run({ before: status, plan, amount, interval, via });
  }

  async function leave() {
    // Held from the tap, so a second tap while the unsent-message check runs starts nothing.
    if (leaving.current) return;
    leaving.current = true;
    try {
      if (!(await confirmUnsentSendLoss("sign-out"))) return;
      // Hang up while the session still exists, so the server records the call's end.
      await endCallBeforeSessionEnd();
      await signOut();
      replaceWithSignIn();
    } catch (err) {
      Alert.alert(errorText(err, t`Could not sign out`));
    } finally {
      leaving.current = false;
    }
  }

  const topBar = (
    // A solid row, so scrolled content never slides under the status bar or this action.
    <View
      style={[
        styles.topBar,
        { paddingTop: insets.top, height: insets.top + 52, backgroundColor: tokens.background },
      ]}
    >
      {dismissible ? (
        <GlassIconButton
          accessibilityLabel={t`Close`}
          ios="xmark"
          android="close"
          onPress={() => router.back()}
        />
      ) : (
        <MenuView
          actions={[
            ...(organizationSwitchActions(organizations).length
              ? [
                  {
                    id: "organizations",
                    title: "",
                    displayInline: true,
                    subactions: organizationSwitchActions(organizations),
                  },
                ]
              : []),
            { id: "sign-out", title: t`Sign out` },
            {
              id: "delete-menu",
              title: t`Delete`,
              subactions: [
                ...(deletableOrganization
                  ? [
                      {
                        id: "delete-organization",
                        title: t`Delete organization`,
                        attributes: { destructive: true },
                      },
                    ]
                  : []),
                { id: "delete", title: t`Delete account`, attributes: { destructive: true } },
              ],
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            if (pending || deletion.pending) return;
            if (nativeEvent.event === "delete") void deletion.request();
            else if (nativeEvent.event === "delete-organization")
              router.push("/organization?delete=1");
            else if (nativeEvent.event === "sign-out") void leave();
            else organizationAction(nativeEvent.event);
          }}
          // The 44-point target reaches 2 points past the bar's inset so the icon stays put; the
          // menu host drops its child's margin, so the offset sits on the host.
          style={{ marginEnd: -2 }}
        >
          <View
            accessible
            accessibilityLabel={t`Account`}
            accessibilityRole="button"
            style={styles.account}
          >
            <NativeSymbol
              ios="person.crop.circle"
              android="person-circle-outline"
              size={24}
              color={tokens.mutedForeground}
            />
          </View>
        </MenuView>
      )}
      {deletion.dialog}
    </View>
  );

  if (!status || webCheckout === undefined || (sellsInStore && !webCheckout && offers.isPending)) {
    return (
      <View style={[styles.screen, { backgroundColor: tokens.background }, sideInsets]}>
        {topBar}
        <View style={[styles.screen, styles.center]}>
          {loadFailed ? (
            <LoadFailure
              message={t`Could not load billing`}
              actionLabel={t`Try again`}
              centered
              onRetry={load}
            />
          ) : (
            <LoadingIndicator accessibilityLabel={t`Loading…`} />
          )}
        </View>
      </View>
    );
  }

  if (started) {
    const canTryCredits =
      started === "byok" &&
      status.state === "trialing" &&
      (status.balanceUsd ?? 0) > 0 &&
      status.creditPurchasesEnabled;
    const endsAt = planEndsAt(status);
    const freeUntil = endsAt
      ? new Date(endsAt).toLocaleDateString(dateLocale, { month: "long", day: "numeric" })
      : null;
    return (
      <View
        style={[
          styles.screen,
          styles.center,
          {
            backgroundColor: tokens.background,
            paddingBottom: contentBottomInset + 16,
          },
          sideInsets,
        ]}
      >
        <View style={styles.done}>
          <NativeSymbol
            ios="checkmark.circle.fill"
            android="checkmark-circle"
            size={64}
            color={tokens.success}
          />
          <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground }]}>
            {status.state === "trialing" ? t`Your free trial has started` : t`You're all set`}
          </Text>
          {status.state === "trialing" && freeUntil ? (
            <Text style={[styles.lead, { color: tokens.mutedForeground }]}>
              {t`Free until ${ph({ date: freeUntil })}`}
            </Text>
          ) : null}
          {canTryCredits && webCheckout ? (
            <Text style={[styles.lead, { color: tokens.mutedForeground }]}>
              {t`You can try Rakazo with your credits. When they run out, connect your own AI or buy more credits.`}
            </Text>
          ) : null}
        </View>
        <View style={styles.footer}>
          <NativeActionButton
            label={started === "byok" ? t`Connect your AI` : t`Start using Rakazo`}
            onPress={() => {
              router.back();
              if (started === "byok") router.push("/models");
            }}
          />
          {canTryCredits ? (
            <NativeActionButton
              label={t`Try with Rakazo credits`}
              prominence="plain"
              onPress={() => router.back()}
            />
          ) : null}
        </View>
      </View>
    );
  }

  const notice = (title: string, detail: string | null, action: ReactNode) => (
    <View
      style={[
        styles.screen,
        { backgroundColor: tokens.background, paddingBottom: contentBottomInset + 16 },
        sideInsets,
      ]}
    >
      {topBar}
      <View style={styles.done}>
        <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground }]}>
          {title}
        </Text>
        {detail ? (
          <Text style={[styles.lead, { color: tokens.mutedForeground }]}>{detail}</Text>
        ) : null}
      </View>
      {action}
    </View>
  );

  // Google Play builds may not open the web portal that recovers a web subscription.
  const recoverable = paymentOverdue(status) && (status.storeManaged || Platform.OS !== "android");
  if (!webCheckout && !store && !status.storeManaged && !recoverable)
    return notice(t`No plan yet`, t`Plans can't be bought in this app.`, null);

  // A new plan would bill beside the overdue one, so only the billing portal is offered.
  if (status.storeManaged || (paymentOverdue(status) && (!dismissible || !webCheckout))) {
    return notice(
      status.storeManaged && !paymentOverdue(status)
        ? t`Your subscription or API key`
        : t`Payment failed`,
      null,
      status.canManage ? (
        <View style={styles.footer}>
          <NativeActionButton
            label={t`Manage billing`}
            busy={portal.pending}
            onPress={() => portal.run()}
          />
        </View>
      ) : null,
    );
  }

  const offer = store ? (store[interval].trial ? "trial" : "subscribe") : ownKeyOffer(status);
  const trialDays = store ? STORE_TRIAL_DAYS : status.trialDays;
  // From Billing, the plan already paid for is marked and cannot be bought again.
  const subscribed = dismissible ? subscribedPlan(status) : null;
  const annualCents = status.byokPriceCents ? status.byokAnnualPriceCents : null;
  const yearly = interval === "year" && annualCents;
  const usd = (cents: number) => formatBillingAmount(cents, "usd", dateLocale);
  const monthlyPrice =
    store?.month.price ?? (status.byokPriceCents ? usd(status.byokPriceCents) : null);
  // What the chosen plan bills each period, as the terms and trial timeline state it.
  const ownKeyPrice = store?.[interval].price ?? (yearly ? usd(yearly) : monthlyPrice);
  const creditPrice = usd(amount);
  const features: { label: string; ios: string; android: SymbolName; color: string }[] = [
    {
      label: t`Bots with their own computer`,
      ios: "desktopcomputer",
      android: "desktop-outline",
      color: botColors[2],
    },
    {
      label: t`Routines that run while you're away`,
      ios: "clock.arrow.circlepath",
      android: "time-outline",
      color: botColors[5],
    },
    {
      label: t`Web, desktop and mobile apps`,
      ios: "iphone",
      android: "phone-portrait-outline",
      color: botColors[0],
    },
  ];
  const cta =
    plan === "credits" || offer === "subscribe"
      ? t`Subscribe`
      : offer === "trial"
        ? t`Start free trial`
        : t`Continue`;
  const ownKeyTerms = (price: string, freeDays: number | null) =>
    freeDays
      ? yearly
        ? t`${ph({ days: freeDays })} days free, then ${ph({ price })} / year. Cancel anytime.`
        : t`${ph({ days: freeDays })} days free, then ${ph({ price })} / month. Cancel anytime.`
      : yearly
        ? t`${ph({ price })} / year. Cancel anytime.`
        : t`${ph({ price })} / month. Cancel anytime.`;
  const terms =
    plan === "credits"
      ? t`${ph({ price: creditPrice })} / month. Cancel anytime.`
      : ownKeyPrice
        ? ownKeyTerms(ownKeyPrice, offer === "trial" ? trialDays : null)
        : null;
  // Apple sets its own price, and may refuse a trial this Apple Account already used.
  const secondOffer = webCheckout && plan === "byok" ? storeOffer?.[interval] : undefined;
  const secondTerms =
    secondOffer && ownKeyTerms(secondOffer.price, secondOffer.trial ? STORE_TRIAL_DAYS : null);

  return (
    <View style={[styles.screen, { backgroundColor: tokens.background }, sideInsets]}>
      {topBar}
      <ScrollView contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="never">
        <View style={styles.hero}>
          <View
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={styles.crew}
          >
            {CREW.map((bot, index) => (
              <View
                key={bot.color}
                style={[styles.crewBot, { zIndex: index === 2 ? 2 : index % 2 }]}
              >
                <BotAvatar
                  color={`${bot.color}::shape_${bot.shape}`}
                  size={bot.size}
                  motion={index === 2 ? "live" : "static"}
                />
              </View>
            ))}
          </View>
          <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground }]}>
            {t`Put your bots to work`}
          </Text>
          {status.freePeriodEnded ? (
            <>
              <Text style={[styles.lead, { color: tokens.mutedForeground }]}>
                {t`Thanks for being an early user. Running Rakazo in the cloud has real costs, so it's now paid. It's still free if you self-host.`}
              </Text>
              <LegalLink label={t`Self-hosting guide`} url={SELF_HOST_URL} />
            </>
          ) : !dismissible && monthlyPrice ? (
            <Text style={[styles.lead, { color: tokens.mutedForeground }]}>
              {t`A subscription is required to use Rakazo.`}
            </Text>
          ) : null}
        </View>
        <View style={styles.features}>
          {features.map((feature) => (
            <View key={feature.label} style={styles.feature}>
              <View
                style={[
                  styles.featureIcon,
                  { backgroundColor: translucentColor(feature.color, 0.16) },
                ]}
              >
                <NativeSymbol
                  ios={feature.ios}
                  android={feature.android}
                  size={17}
                  color={feature.color}
                />
              </View>
              <Text style={[styles.featureLabel, { color: tokens.foreground }]}>
                {feature.label}
              </Text>
            </View>
          ))}
        </View>
        <View accessibilityRole="radiogroup" style={styles.plans}>
          <PlanCard
            selected={plan === "byok"}
            onPress={() => setPlan("byok")}
            title={t`Your subscription or API key`}
            price={
              yearly
                ? t`${ph({ price: store?.year.price ?? usd(yearly) })} / year`
                : monthlyPrice
                  ? t`${ph({ price: monthlyPrice })} / month`
                  : t`Free`
            }
            accessory={
              monthlyPrice && annualCents && status.byokPriceCents ? (
                <NativeSegmentedControl
                  accessibilityLabel={t`Billing period`}
                  value={interval}
                  onChange={(next) => {
                    setByokInterval(next);
                    setPlan("byok");
                  }}
                  options={[
                    { value: "month", label: t`Monthly` },
                    {
                      value: "year",
                      label: store
                        ? t`Yearly`
                        : t`Yearly −${ph({ percent: Math.round((1 - annualCents / (status.byokPriceCents * 12)) * 100) })}%`,
                    },
                  ]}
                />
              ) : undefined
            }
            detail={t`Works with your ChatGPT or Claude plan.`}
            badge={
              subscribed === "byok"
                ? t`Current plan`
                : offer === "trial"
                  ? t`${ph({ days: trialDays })} days free`
                  : undefined
            }
          />
          {store || status.creditPurchasesEnabled === false ? null : (
            <PlanCard
              selected={plan === "credits"}
              onPress={() => setPlan("credits")}
              title={t`AI included`}
              badge={subscribed === "credits" ? t`Current plan` : undefined}
              price={{
                label: t`${ph({ price: creditPrice })} / month`,
                control: (
                  <MenuView
                    actions={offeredCreditAmounts(status).map((value) => {
                      const usage = planUsageLabel(value, dateLocale);
                      return {
                        id: String(value),
                        title: usage
                          ? t`${ph({ price: usd(value) })} / month, ${ph({ usage })}`
                          : t`${ph({ price: usd(value) })} / month`,
                        state: amount === value ? ("on" as const) : ("off" as const),
                      };
                    })}
                    onPressAction={({ nativeEvent }) => {
                      setAmount(ModelCreditAmountSchema.parse(Number(nativeEvent.event)));
                      setPlan("credits");
                    }}
                  >
                    <View
                      accessible
                      accessibilityRole="button"
                      accessibilityLabel={t`${ph({ price: creditPrice })} / month`}
                      style={styles.amount}
                    >
                      <Text style={[styles.price, { color: tokens.foreground }]}>
                        {t`${ph({ price: creditPrice })} / month`}
                      </Text>
                      <NativeSymbol
                        ios="chevron.up.chevron.down"
                        android="chevron-expand"
                        size={12}
                        color={tokens.mutedForeground}
                      />
                    </View>
                  </MenuView>
                ),
              }}
              detail={t`No API key needed. AI usage included.`}
            />
          )}
        </View>
        {plan === "byok" && offer === "trial" && ownKeyPrice ? (
          <View style={styles.timeline}>
            <TimelineStep
              ios="lock.open.fill"
              android="lock-open"
              title={t`Today`}
              detail={t`Full access, nothing to pay`}
              color={botColors[0]}
              connected
            />
            <TimelineStep
              ios="creditcard.fill"
              android="card"
              title={t`Day ${ph({ days: trialDays })}`}
              detail={
                yearly
                  ? t`${ph({ price: ownKeyPrice })} / year begins`
                  : t`${ph({ price: ownKeyPrice })} / month begins`
              }
            />
          </View>
        ) : null}
      </ScrollView>
      <View
        style={[
          styles.stickyFooter,
          {
            backgroundColor: tokens.background,
            borderTopColor: tokens.border,
            paddingBottom: contentBottomInset + 8,
          },
        ]}
      >
        <View style={styles.footer}>
          {status.canManage ? (
            <>
              <NativeActionButton
                label={cta}
                busy={pending}
                disabled={plan === subscribed}
                onPress={() => choose(store ? "store" : "web")}
              />
              {terms && plan !== subscribed ? (
                <Text style={[styles.terms, { color: tokens.mutedForeground }]}>{terms}</Text>
              ) : null}
              {secondOffer ? (
                <NativeActionButton
                  label={t`Subscribe with the App Store`}
                  prominence="plain"
                  disabled={pending}
                  onPress={() => choose("store")}
                />
              ) : null}
              {secondTerms && secondTerms !== terms ? (
                <Text style={[styles.terms, { color: tokens.mutedForeground }]}>{secondTerms}</Text>
              ) : null}
            </>
          ) : (
            <Text style={[styles.terms, { color: tokens.mutedForeground }]}>
              {t`Only the owner of this account can choose a plan.`}
            </Text>
          )}
          <View style={styles.legal}>
            <LegalLink label={t`Terms`} url={TERMS_URL} />
            <LegalLink label={t`Privacy`} url={AI_PRIVACY_URL} />
            {storeOffer && Platform.OS === "ios" ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                hitSlop={8}
                onPress={() => choose("restore")}
              >
                <Text style={[styles.legalLabel, { color: tokens.mutedForeground }]}>
                  {t`Restore purchases`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}

function PlanCard({
  selected,
  onPress,
  title,
  price,
  detail,
  badge,
  accessory,
}: {
  selected: boolean;
  onPress: () => void;
  title: string;
  /** Text, or a control that picks it with its text as the label read for the plan. */
  price: string | { label: string; control: ReactNode };
  detail: string;
  badge?: string;
  accessory?: ReactNode;
}) {
  const tokens = useMobileTokens();
  return (
    <View
      style={[
        styles.plan,
        {
          backgroundColor: tokens.card,
          borderColor: selected ? tokens.primary : tokens.border,
          borderWidth: selected ? 2 : 1,
          // The thicker border must not shift the content.
          padding: selected ? 15 : 16,
        },
      ]}
    >
      <Pressable
        accessibilityRole="radio"
        accessibilityState={{ checked: selected }}
        accessibilityLabel={[title, typeof price === "string" ? price : price.label, badge, detail]
          .filter(Boolean)
          .join(", ")}
        onPress={onPress}
        style={styles.planPress}
      >
        <View style={styles.planHeader}>
          <NativeSymbol
            ios={selected ? "checkmark.circle.fill" : "circle"}
            android={selected ? "checkmark-circle" : "ellipse-outline"}
            size={22}
            color={selected ? tokens.primary : tokens.faintForeground}
          />
          <Text style={[styles.planTitle, { color: tokens.foreground }]}>{title}</Text>
        </View>
        <View style={styles.planBody}>
          <View style={styles.priceRow}>
            {typeof price === "string" ? (
              <Text style={[styles.price, { color: tokens.foreground }]}>{price}</Text>
            ) : null}
            {badge ? (
              <View style={[styles.badge, { backgroundColor: tokens.primary }]}>
                <Text style={[styles.badgeLabel, { color: tokens.primaryForeground }]}>
                  {badge}
                </Text>
              </View>
            ) : null}
          </View>
          <Text style={[styles.planDetail, { color: tokens.mutedForeground }]}>{detail}</Text>
        </View>
      </Pressable>
      {/* Controls sit outside the radio, so VoiceOver can reach each one. */}
      {typeof price === "string" ? null : <View style={styles.planAccessory}>{price.control}</View>}
      {accessory ? <View style={styles.planAccessory}>{accessory}</View> : null}
    </View>
  );
}

function TimelineStep({
  ios,
  android,
  title,
  detail,
  color,
  connected = false,
}: {
  ios: string;
  android: SymbolName;
  title: string;
  detail: string;
  /** A bot colour for the free step; the paid step stays ink. */
  color?: string;
  connected?: boolean;
}) {
  const tokens = useMobileTokens();
  return (
    <View style={styles.step}>
      <View style={styles.stepRail}>
        <View style={[styles.stepIcon, { backgroundColor: color ?? tokens.primary }]}>
          <NativeSymbol
            ios={ios}
            android={android}
            size={13}
            color={color ? botEyeColor : tokens.primaryForeground}
          />
        </View>
        {connected ? <View style={[styles.stepLine, { backgroundColor: tokens.border }]} /> : null}
      </View>
      <View style={styles.stepText}>
        <Text style={[styles.stepTitle, { color: tokens.foreground }]}>{title}</Text>
        <Text style={[styles.planDetail, { color: tokens.mutedForeground }]}>{detail}</Text>
      </View>
    </View>
  );
}

function LegalLink({ label, url }: { label: string; url: string }) {
  const tokens = useMobileTokens();
  return (
    <Pressable accessibilityRole="link" hitSlop={8} onPress={() => void openExternalUrl(url)}>
      <Text style={[styles.legalLabel, { color: tokens.mutedForeground }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  topBar: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    paddingHorizontal: 20,
  },
  account: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  content: {
    width: "100%",
    maxWidth: FORM_COLUMN_WIDTH,
    alignSelf: "center",
    paddingHorizontal: 24,
    paddingTop: 12,
    paddingBottom: 24,
    gap: 28,
  },
  hero: { alignItems: "center", gap: 16 },
  title: { fontSize: 30, lineHeight: 36, fontWeight: "600", textAlign: "center" },
  lead: { ...typeScale.body, textAlign: "center" },
  features: { gap: 14 },
  feature: { flexDirection: "row", alignItems: "center", gap: 12 },
  crew: { flexDirection: "row", alignItems: "flex-end", justifyContent: "center", height: 68 },
  crewBot: { marginHorizontal: -5 },
  featureIcon: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  featureLabel: { ...typeScale.body, flex: 1 },
  plans: { gap: 12 },
  plan: { borderRadius: 18, gap: 8 },
  planHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  planTitle: { ...typeScale.cardTitle, flex: 1 },
  planBody: { paddingLeft: 32, gap: 2 },
  planPress: { gap: 8 },
  planAccessory: { marginTop: 4, marginLeft: 32 },
  price: { fontSize: 22, lineHeight: 28, fontWeight: "600" },
  planDetail: typeScale.secondary,
  amount: { flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start" },
  priceRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  badge: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  badgeLabel: { ...typeScale.footnote, fontWeight: "600" },
  timeline: { paddingHorizontal: 4 },
  step: { flexDirection: "row", gap: 12 },
  stepRail: { alignItems: "center", width: 26 },
  stepIcon: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: "center",
    justifyContent: "center",
  },
  stepLine: { width: 2, flex: 1, minHeight: 18, marginVertical: 4 },
  stepText: { flex: 1, gap: 2, paddingBottom: 16 },
  stepTitle: { ...typeScale.body, fontWeight: "600" },
  footer: {
    gap: 10,
    width: "100%",
    maxWidth: FORM_COLUMN_WIDTH,
    alignSelf: "center",
    paddingHorizontal: 24,
  },
  stickyFooter: { paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth },
  terms: { ...typeScale.caption, textAlign: "center" },
  legal: { flexDirection: "row", justifyContent: "center", gap: 24 },
  legalLabel: { ...typeScale.footnote, textDecorationLine: "underline" },
  failed: { alignItems: "center", gap: 14, paddingHorizontal: 32 },
  done: { flex: 1, alignItems: "center", justifyContent: "center", gap: 14, paddingHorizontal: 32 },
});
