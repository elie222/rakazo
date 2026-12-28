import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type {
  BillingStatus,
  PlanLimits,
  UsageSummary,
  WorkspaceAppDescriptor,
  WorkspaceAppId,
} from "@rakazo/contracts";
import {
  CHANGELOG_URL,
  enabledWorkspaceApps,
  FEEDBACK_ISSUE_URL,
  modelCreditsUsd,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  parseLabs,
  planWindowRemainingPercent,
  SELF_HOST_URL,
  SUPPORT_EMAIL,
} from "@rakazo/contracts";
import { accountDisplay, formatCompactCount } from "@rakazo/core";
import {
  customUsageNames,
  formatUsageCost,
  usageModelCatalog,
  usageModelKey,
  usageModelLabels,
} from "@rakazo/core/usage-model-labels";
import { customUsageNote, formatResetWait, kindUsageRows } from "@rakazo/i18n/billing";
import type { Href } from "expo-router";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import type { ComponentProps } from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BOT_TEMPLATES_SYMBOL } from "../../components/bots/bot-template-icon";
import { useAccountSwitching } from "../../components/inbox/account-switching";
import { OrganizationRowMenu } from "../../components/inbox/organization-menu";
import { ServerRowMenu } from "../../components/inbox/server-menu";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeSymbol } from "../../components/native/native-symbol";
import {
  ApprovalModeRow,
  ApprovalRulesRow,
} from "../../components/settings/approval-settings-rows";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
  useStackedSettings,
} from "../../components/settings/settings-group";
import { SpendingLimitRow, useSpendingStatus } from "../../components/settings/spending-limit-row";
import { AccountInitial } from "../../components/ui/account-initial";
import { AppMark } from "../../components/ui/app-mark";
import { RowMenu } from "../../components/ui/row-menu";
import { currentApiBase, rpc } from "../../lib/api/api";
import { displaySavedServer } from "../../lib/api/endpoint";
import type { MobileMe } from "../../lib/api/mobile-types";
import { savedServers } from "../../lib/api/saved-servers";
import {
  ADD_ACCOUNT,
  accountTitle,
  addAccountAction,
  otherAccounts,
  showsServerRow,
} from "../../lib/api/server-menu";
import {
  currentSessionAccount,
  parkedAccounts,
  subscribeParkedAccounts,
} from "../../lib/api/server-sessions";
import { errorText } from "../../lib/api/user-error";
import { signOut } from "../../lib/auth/api-auth";
import { replaceWithSignIn } from "../../lib/auth/auth-routing";
import { selfHosted, showSelfHostedSupport } from "../../lib/billing/self-hosted-support";
import { endCallBeforeSessionEnd } from "../../lib/calls/call-session";
import { appUsageSupported } from "../../lib/devices/app-usage";
import { dateLocaleForUi, useUiLocale } from "../../lib/i18n/i18n";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useMobileTokens, useThemedStyles } from "../../lib/native/native";
import { WORKSPACE_APP_META } from "../../lib/navigation/workspace-apps";
import { formatUpdateLabel, getAppVersionInfo } from "../../lib/platform/app-version";
import { openExternalUrl, openMailto } from "../../lib/platform/open-url";
import { openWriteReview, writeReviewUrl } from "../../lib/platform/store-review";
import { openStoreListing, useStoreUpdateAvailable } from "../../lib/platform/store-update";
import { allAccounts, useAllAccounts } from "../../lib/preferences/all-accounts";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { useApprovalSettings } from "../../lib/settings/approval-settings";
import {
  isSettingsReturnPath,
  openFromSettings,
  useRestoreSpaces,
} from "../../lib/settings/back-to-settings";
import { createSettingsPageStyles } from "../../lib/settings/settings-page-styles";
import { isSettingsLink, openFromSettingsSheet } from "../../lib/settings/settings-sheet";
import { activeOrganization, useOrganizations } from "../../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";

const ACCOUNT_SETTINGS_ACTION = "account-settings";

type Icon = Pick<ComponentProps<typeof NativeSymbol>, "ios" | "android">;
type SettingsLink = { title: string; href: Href; icon: Icon };

/** The settings hub: the account, then settings in web nav order, shortcuts, usage/billing and support. */
export default function Account() {
  useRestoreSpaces();
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const locale = useUiLocale();
  const router = useRouter();
  const tokens = useMobileTokens();
  const { focus } = useLocalSearchParams<{ focus?: string }>();
  const [me, setMe] = useState<MobileMe | null>(null);
  const parked = useSyncExternalStore(subscribeParkedAccounts, parkedAccounts);
  const current = currentApiBase();
  const servers = savedServers();
  const signedIn = useSyncExternalStore(subscribeParkedAccounts, () =>
    currentSessionAccount(current),
  );
  const others = otherAccounts(current, signedIn, parked);
  const showAll = useAllAccounts();
  const severalAccounts = others.length > 0;
  // A switch lands in the other account's inbox; this page showed the previous one.
  const accountSwitching = useAccountSwitching(current, signedIn, () => router.dismissTo("/"));
  const account = accountDisplay(me ?? {}, t`Your account`);
  const [signingOut, setSigningOut] = useState(false);
  // Held from the tap, so a second tap while the unsent-message check runs starts nothing.
  const signOutStarted = useRef(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  // Subscription allowances and a credit balance show only for members who have them.
  const [plans, setPlans] = useState<PlanLimits[]>([]);
  const [creditsUsd, setCreditsUsd] = useState<number | null>(null);
  const [planUsage, setPlanUsage] = useState<BillingStatus["planUsage"]>();
  const [planEnding, setPlanEnding] = useState(false);
  const [kindUsage, setKindUsage] = useState<BillingStatus["kindUsage"]>();
  // Messaging appears only on servers that have a chat app connected, as on web.
  const [messagingEnabled, setMessagingEnabled] = useState(false);
  const stacked = useStackedSettings();
  const styles = useThemedStyles(createAccountStyles);
  const versionInfo = getAppVersionInfo();
  const updateLabel = formatUpdateLabel(versionInfo.update);
  const versionAccessibility = [versionInfo.nativeLabel, updateLabel].filter(Boolean).join(". ");
  const storeUpdateAvailable = useStoreUpdateAvailable();
  const approvals = useApprovalSettings(ACCOUNT_SETTINGS);
  const spending = useSpendingStatus();
  const organizations = useOrganizations().data;

  const icon = ({ ios, android }: Icon) => (
    <NativeSymbol ios={ios} android={android} color={tokens.mutedForeground} />
  );
  const settingsLink = ({ title, href, icon: glyph }: SettingsLink) => (
    <SettingsRow
      key={typeof href === "string" ? href : href.pathname}
      accessibilityRole="button"
      chevron="right"
      disabled={signingOut}
      leading={icon(glyph)}
      onPress={() => {
        if (isSettingsReturnPath(href)) {
          openFromSettings(router, { pathname: href }, "/account");
        } else if (typeof href === "string" && isSettingsLink(href)) {
          router.push(href);
        } else {
          openFromSettingsSheet(router, href);
        }
      }}
      title={title}
    />
  );

  // Read on every visit, so a name changed on the Account page shows on return.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      void rpc("me")
        .then((next) => {
          if (active) setMe(next);
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }, []),
  );

  useEffect(() => {
    void rpc("usage/summary")
      .then(setUsage)
      .catch(() => undefined);
    void rpc("usage/limits", { includeUnavailable: true })
      .then(setPlans)
      .catch(() => undefined);
    void rpc("billing/status")
      .then((status) => {
        setPlanUsage(status.planUsage);
        setPlanEnding(status.cancelAtPeriodEnd);
        setCreditsUsd(status.planUsage ? null : modelCreditsUsd(status));
        setKindUsage(status.kindUsage);
      })
      .catch(() => undefined);
  }, []);

  // Checked on every visit, so a failed check never hides Messaging for good.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      void rpc("messaging/status")
        .then((status) => {
          if (active) setMessagingEnabled(status.enabled);
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }, []),
  );

  const count = new Intl.NumberFormat(dateLocaleForUi(locale));
  const usd = new Intl.NumberFormat(dateLocaleForUi(locale), {
    style: "currency",
    currency: "USD",
  });
  type UsageRow = Pick<UsageSummary, "totalTokens" | "costUsd" | "partial">;
  // A `+` marks a figure some of the calls did not report.
  const tokenCount = ({ totalTokens, partial }: UsageRow) =>
    totalTokens == null
      ? "—"
      : `${formatCompactCount(totalTokens, dateLocaleForUi(locale))}${partial?.includes("totalTokens") ? "+" : ""}`;
  const cost = ({ costUsd, partial }: UsageRow) =>
    costUsd == null ? undefined : formatUsageCost(usd, costUsd, partial?.includes("costUsd"));
  const usageFooter = usage?.partial?.some((key) => key === "totalTokens" || key === "costUsd")
    ? t`+ means some calls did not report this figure.`
    : undefined;
  const usageBlock = (
    <SettingsRow
      key="usage"
      accessible
      title={t`Usage`}
      detail={
        usage
          ? t`${ph({ runs: count.format(usage.runs) })} runs, ${ph({ tokens: tokenCount(usage) })} tokens`
          : undefined
      }
      value={usage ? cost(usage) : undefined}
    />
  );
  const planReset = planUsage ? formatResetWait(planUsage.resetsAt) : "";
  const creditsRow = planUsage ? (
    <SettingsRow
      key="credits"
      accessible
      title={t`AI usage`}
      detail={
        !planReset
          ? undefined
          : planEnding
            ? t`Ends in ${ph({ reset: planReset })}`
            : t`Resets in ${ph({ reset: planReset })}`
      }
      value={t`${ph({ percent: Math.round(planUsage.usedPercent) })}% used`}
    />
  ) : creditsUsd !== null ? (
    <SettingsRow
      key="credits"
      accessible
      title={t`Credits`}
      value={t`${ph({ amount: usd.format(creditsUsd) })} left`}
    />
  ) : null;
  const kindRows = kindUsageRows(kindUsage ?? [], dateLocaleForUi(locale)).map((row) => (
    <SettingsRow
      key={`kind-${row.kind}`}
      accessible
      title={row.label}
      value={row.used}
      detail={row.limit?.text}
    />
  ));
  const refreshPlan = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (credentialId: string, send) => {
      setPlans(
        await send("usage/limits", { refresh: true, credentialId, includeUnavailable: true }),
      );
    },
  });
  const period = { session: t`Session`, week: t`Weekly`, month: t`Monthly` };
  const planGroups = plans.map((plan) => {
    const refreshingThis = refreshPlan.pending && refreshPlan.input === plan.credentialId;
    const failedThis = Boolean(refreshPlan.error && refreshPlan.input === plan.credentialId);
    const footer = failedThis
      ? t`Could not refresh allowance.`
      : plan.status === "stale"
        ? t`Showing last reading`
        : undefined;
    return (
      <SettingsGroup
        key={plan.credentialId}
        label={plan.label === plan.name ? plan.name : `${plan.name} · ${plan.label}`}
        footer={footer}
      >
        {plan.windows.length ? (
          plan.windows.map((window) => {
            const reset = formatResetWait(window.resetsAt);
            const remaining = Math.round(planWindowRemainingPercent(window));
            return (
              <SettingsRow
                key={window.period}
                accessible
                title={period[window.period]}
                detail={reset ? t`Resets in ${ph({ reset })}` : undefined}
                value={t`${ph({ remaining })}% left`}
              />
            );
          })
        ) : (
          <SettingsRow key="unavailable" accessible title={t`Allowance unavailable right now.`} />
        )}
        <SettingsRow
          key="refresh"
          accessibilityRole="button"
          disabled={refreshPlan.pending}
          title={refreshingThis ? t`Refreshing…` : t`Refresh`}
          onPress={() => refreshPlan.run(plan.credentialId)}
        />
      </SettingsGroup>
    );
  });
  const enabled = focus === "usage" && !!usage?.models?.length;
  const credentials = useScreenQuery(rpcQuery("models/credentials"), {
    enabled:
      enabled && !!usage?.models?.some((row) => row.provider === OPENAI_COMPATIBLE_PROVIDER_ID),
  });
  const catalog = useScreenQuery(rpcQuery("models/list"), { enabled });
  const mediaCatalog = useScreenQuery(rpcQuery("models/media", {}), { enabled });
  const customNames = customUsageNames(credentials.data);
  const labels = usageModelLabels(
    usage?.models ?? [],
    usageModelCatalog(catalog.data, mediaCatalog.data),
    catalog.isError || mediaCatalog.isError
      ? t`Model name unavailable`
      : catalog.data && mediaCatalog.data
        ? t`Unlisted model`
        : t`Loading model name…`,
    customNames,
    t`All models`,
  );
  const usageModels = usage?.models?.length ? (
    <SettingsGroup footer={customUsageNote(usage.models, customNames)}>
      {usage.models.map((row) => {
        const key = usageModelKey(row);
        const { label, providerLabel } = labels.byKey.get(key)!;
        const totals = t`${ph({ calls: count.format(row.modelCalls) })} calls, ${ph({ tokens: tokenCount(row) })} tokens`;
        return (
          <SettingsRow
            key={key}
            accessible
            title={label}
            detail={providerLabel ? `${providerLabel}, ${totals}` : totals}
            value={cost(row)}
          />
        );
      })}
    </SettingsGroup>
  ) : null;

  async function handleSignOut() {
    // Never alongside a switch, which is parking and adopting sessions.
    if (signOutStarted.current || !accountSwitching.canAct()) return;
    signOutStarted.current = true;
    if (!(await confirmUnsentSendLoss("sign-out"))) {
      signOutStarted.current = false;
      return;
    }
    setSigningOut(true);
    setSignOutError(null);
    try {
      // Hang up while the session still exists, so the server records the call's end.
      await endCallBeforeSessionEnd();
      await signOut({ allAccounts: severalAccounts });
      replaceWithSignIn();
    } catch (err) {
      setSignOutError(errorText(err, t`Could not sign out`));
      setSigningOut(false);
      signOutStarted.current = false;
    }
  }

  const shortcuts: SettingsLink[] = [
    {
      title: t`Integrations`,
      href: "/integrations",
      icon: { ios: "puzzlepiece.extension", android: "extension-puzzle-outline" },
    },
    {
      title: t`Skills`,
      href: "/skills",
      icon: { ios: "scroll", android: "document-text-outline" },
    },
    {
      title: t`Bot templates`,
      href: "/bot-templates",
      icon: BOT_TEMPLATES_SYMBOL,
    },
    {
      title: t`Artifacts`,
      href: "/artifacts",
      icon: { ios: "folder", android: "folder-outline" },
    },
    {
      title: t`Pages shared with you`,
      href: "/shared-pages",
      icon: { ios: "doc.on.doc", android: "documents-outline" },
    },
    ...enabledWorkspaceApps(me?.labs, { showCollections: true }).map(
      (app: WorkspaceAppDescriptor) => {
        const meta = WORKSPACE_APP_META[app.id as WorkspaceAppId];
        return {
          title: meta.label(),
          href: app.mobilePath as Href,
          icon: { ios: meta.ios, android: meta.android },
        };
      },
    ),
  ];

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={[styles.content, stacked && styles.compactContent]}
        contentInsetAdjustmentBehavior="automatic"
      >
        {focus === "usage" ? (
          <>
            <SettingsGroup footer={usageFooter}>
              {usageBlock}
              {creditsRow}
              {kindRows}
            </SettingsGroup>
            {planGroups}
            {usageModels}
          </>
        ) : null}
        <SettingsGroup>
          <RowMenu
            key="profile"
            actions={[
              { id: ACCOUNT_SETTINGS_ACTION, title: t`Account settings`, image: "gearshape" },
              addAccountAction(t`Add account…`),
            ]}
            onAction={(action) => {
              if (signOutStarted.current || !accountSwitching.canAct()) return;
              if (action === ACCOUNT_SETTINGS_ACTION) router.push("/profile");
              else if (action === ADD_ACCOUNT) void accountSwitching.addAccount();
            }}
          >
            <SettingsRow
              accessible
              accessibilityRole="button"
              accessibilityLabel={t`${ph({ name: account.label })}: account settings or add an account`}
              accessibilityState={severalAccounts ? { selected: true } : undefined}
              chevron="down"
              detail={me?.email && account.label !== me.email ? me.email : undefined}
              dimmed={accountSwitching.switching}
              prominent
              leading={
                severalAccounts ? <AccountInitial initial={account.initial ?? "?"} /> : undefined
              }
              title={account.label}
            />
          </RowMenu>
          {others.map((other) => (
            <SettingsRow
              key={`${other.apiBase}\n${other.userId}`}
              accessibilityLabel={t`Switch to ${ph({ account: accountTitle(other) })}`}
              detail={other.apiBase === current ? undefined : displaySavedServer(other.apiBase)}
              dimmed={accountSwitching.switching}
              disabled={signingOut}
              leading={<AccountInitial initial={accountDisplay(other, "?").initial ?? "?"} />}
              onPress={() => {
                if (signOutStarted.current || !accountSwitching.canAct()) return;
                void accountSwitching.switchToAccount(other);
              }}
              title={other.email}
            />
          ))}
          {severalAccounts ? (
            <SettingsSwitch
              label={t`Show all accounts in inbox`}
              value={showAll}
              onChange={(value) => void allAccounts.set(value)}
            />
          ) : null}
        </SettingsGroup>

        <SettingsGroup>
          {[
            {
              title: t`General`,
              href: "/general",
              icon: { ios: "gearshape", android: "settings-outline" },
            } as const,
            {
              title: t`Models`,
              href: "/models",
              icon: { ios: "cpu", android: "hardware-chip-outline" },
            } as const,
          ].map(settingsLink)}
          <ApprovalModeRow
            key="approvals"
            approvals={approvals}
            disabled={signingOut}
            leading={icon({ ios: "checkmark.shield", android: "shield-checkmark-outline" })}
          />
          {approvals.ruleCount ? (
            <ApprovalRulesRow
              key="approval-rules"
              count={approvals.ruleCount}
              disabled={signingOut}
              leading={icon({ ios: "list.bullet", android: "list-outline" })}
              onPress={() => router.push("/approvals")}
            />
          ) : null}
          {settingsLink({
            title: t`Vault`,
            href: "/vault",
            icon: { ios: "key", android: "key-outline" },
          })}
          {me?.paymentWalletProvider
            ? settingsLink({
                title: t`Wallet`,
                href: "/wallet",
                icon: { ios: "wallet.pass", android: "wallet-outline" },
              })
            : null}
          {spending?.shown ? (
            <SpendingLimitRow
              key="spending-limit"
              status={spending}
              disabled={signingOut}
              leading={icon({ ios: "dollarsign.circle", android: "cash-outline" })}
            />
          ) : null}
          {settingsLink({
            title: t`Computers`,
            href: "/computers",
            icon: { ios: "desktopcomputer", android: "desktop-outline" },
          })}
          {appUsageSupported
            ? settingsLink({
                title: t`This phone`,
                href: "/this-phone",
                icon: { ios: "iphone", android: "phone-portrait-outline" },
              })
            : null}
        </SettingsGroup>

        <SettingsGroup>
          {organizations ? (
            <OrganizationRowMenu
              key="organization"
              list={organizations}
              onCreate={() => openFromSettingsSheet(router, "/new-organization")}
              onSettings={() => router.push("/organization")}
            >
              <SettingsRow
                accessible
                accessibilityRole="button"
                accessibilityLabel={t`Organization`}
                accessibilityValue={{ text: activeOrganization(organizations)?.name }}
                chevron="down"
                leading={icon({ ios: "building.2", android: "business-outline" })}
                title={t`Organization`}
                value={activeOrganization(organizations)?.name}
              />
            </OrganizationRowMenu>
          ) : null}
          {settingsLink({
            title: t`Spaces`,
            href: "/spaces",
            icon: { ios: "square.stack", android: "layers-outline" },
          })}
          {showsServerRow(current, servers) ? (
            <ServerRowMenu
              key="server"
              current={current}
              servers={servers}
              switchLock={accountSwitching}
              disabled={signingOut}
              onAddServer={() =>
                openFromSettingsSheet(router, { pathname: "/server", params: { mode: "add" } })
              }
              onSwitched={() => router.dismissTo("/")}
            >
              <SettingsRow
                accessible
                accessibilityRole="button"
                accessibilityLabel={t`Server`}
                accessibilityValue={{ text: displaySavedServer(current) }}
                chevron="down"
                dimmed={accountSwitching.switching}
                disabled={signingOut}
                leading={icon({ ios: "server.rack", android: "server-outline" })}
                title={t`Server`}
                value={displaySavedServer(current)}
              />
            </ServerRowMenu>
          ) : null}
        </SettingsGroup>

        <SettingsGroup>
          {[
            {
              title: t`Memory`,
              href: "/memory",
              icon: { ios: "brain", android: { material: "brain" } },
            } as const,
            {
              title: t`Voice`,
              href: "/voice",
              icon: { ios: "speaker.wave.2", android: "volume-high-outline" },
            } as const,
            ...(messagingEnabled
              ? [
                  {
                    title: t`Messaging`,
                    href: "/messaging",
                    icon: { ios: "message", android: "chatbubble-outline" },
                  } as const,
                ]
              : []),
          ].map(settingsLink)}
        </SettingsGroup>

        <SettingsGroup>{shortcuts.map(settingsLink)}</SettingsGroup>

        {focus !== "usage" ? (
          <>
            <SettingsGroup footer={usageFooter}>
              {usageBlock}
              {creditsRow}
            </SettingsGroup>
            {planGroups}
          </>
        ) : null}

        {me?.billingEnabled || parseLabs(me?.labsAvailable).length ? (
          <SettingsGroup>
            {me?.billingEnabled
              ? settingsLink({
                  title: t`Billing`,
                  href: "/billing",
                  icon: { ios: "creditcard", android: "card-outline" },
                })
              : null}
            {parseLabs(me?.labsAvailable).length
              ? settingsLink({
                  title: t`Labs`,
                  href: "/labs",
                  icon: { ios: "flask", android: "flask-outline" },
                })
              : null}
          </SettingsGroup>
        ) : null}

        <SettingsGroup>
          <SettingsRow
            accessibilityRole="button"
            leading={icon({ ios: "clock.arrow.circlepath", android: "time-outline" })}
            title={t`Changelog`}
            onPress={() => void openExternalUrl(CHANGELOG_URL)}
          />
          {me ? (
            <SettingsRow
              accessibilityRole="button"
              chevron={me.billingEnabled ? "right" : undefined}
              leading={icon({ ios: "bubble.left", android: "chatbubble-ellipses-outline" })}
              title={t`Send feedback`}
              onPress={() => {
                if (me.billingEnabled) {
                  router.push("/feedback");
                  return;
                }
                Alert.alert(t`Send feedback`, t`Open a GitHub issue or email ${SUPPORT_EMAIL}.`, [
                  {
                    text: t`Open a GitHub issue`,
                    onPress: () => void openExternalUrl(FEEDBACK_ISSUE_URL),
                  },
                  {
                    text: t`Email us`,
                    onPress: () => {
                      void openMailto(SUPPORT_EMAIL).then((opened) => {
                        if (!opened) Alert.alert(t`Email us`, SUPPORT_EMAIL);
                      });
                    },
                  },
                  { text: t`Cancel`, style: "cancel" },
                ]);
              }}
            />
          ) : null}
          {selfHosted() ? (
            <>
              <SettingsRow
                accessibilityRole="link"
                title={t`Self-hosting guide`}
                onPress={() => void openExternalUrl(`${SELF_HOST_URL}/#configure-and-operate`)}
              />
              <SettingsRow
                accessibilityRole="button"
                leading={icon({ ios: "heart", android: "heart-outline" })}
                title={t`Support Rakazo`}
                onPress={showSelfHostedSupport}
              />
            </>
          ) : null}
          {writeReviewUrl() ? (
            <SettingsRow
              accessibilityRole="button"
              leading={icon({ ios: "star", android: "star-outline" })}
              title={t`Rate Rakazo`}
              onPress={openWriteReview}
            />
          ) : null}
        </SettingsGroup>

        <View style={styles.section}>
          <NativeActionButton
            disabled={signingOut}
            fill
            label={severalAccounts ? t`Sign out of all accounts` : t`Sign out`}
            onPress={() => void handleSignOut()}
            prominence="secondary"
          />
          {signOutError ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {signOutError}
            </Text>
          ) : null}
        </View>

        <View style={styles.about}>
          <AppMark />
          {versionInfo.nativeLabel || updateLabel ? (
            <View
              accessibilityLabel={versionAccessibility}
              accessibilityRole="summary"
              style={styles.versionFooter}
            >
              {versionInfo.nativeLabel ? (
                <Text style={styles.versionLine}>{versionInfo.nativeLabel}</Text>
              ) : null}
              {updateLabel ? <Text style={styles.versionLine}>{updateLabel}</Text> : null}
            </View>
          ) : null}
          {storeUpdateAvailable ? (
            <NativeActionButton
              label={t`Update`}
              onPress={openStoreListing}
              prominence="secondary"
              size="compact"
              style={styles.updateButton}
            />
          ) : null}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function createAccountStyles() {
  return StyleSheet.create({
    ...createSettingsPageStyles(),
    about: {
      alignItems: "center",
      gap: 16,
      paddingTop: 8,
      paddingBottom: 22,
    },
    versionFooter: {
      alignItems: "center",
    },
    updateButton: {
      alignSelf: "center",
    },
    versionLine: {
      color: native.secondaryLabel,
      fontSize: 13,
      textAlign: "center",
    },
  });
}
