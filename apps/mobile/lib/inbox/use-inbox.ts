import { useLingui } from "@lingui/react/macro";
import { isRetryableError, reportUiLocale } from "@rakazo/core";
import { needsFirstBot } from "@rakazo/core/first-bot";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useFocusEffect } from "expo-router";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { currentApiBase, currentSpaceSelectionGeneration, rpc, selectedSpaceId } from "../api/api";
import { acceptInboxSpace } from "../api/api-server";
import type {
  MobileBot,
  MobileBotSection,
  MobileGroup,
  MobileMe,
  MobileSpace,
} from "../api/mobile-types";
import { currentSessionAccount } from "../api/server-sessions";
import { currentSessionGeneration } from "../api/session";
import type { LoadFailureKind } from "../api/user-error";
import { errorText, loadFailureKind } from "../api/user-error";
import { offerPasskeyOnce } from "../auth/passkey";
import { isPaywallShown } from "../billing/billing";

import { offerSelfHostedSupportOnce } from "../billing/self-hosted-support";
import { setIncomingCallRoster } from "../calls/incoming-calls";
import { checkDeviceTimezone } from "../i18n/device-timezone";
import { getActiveUiLocale } from "../i18n/i18n";
import { appBadgeGeneration } from "../notifications/app-badge";
import { askForReviewIfDue } from "../platform/store-review";
import { accountKey } from "../preferences/all-accounts";
import { accountRpcQuery, queryClient, rpcQuery } from "../query/query";
import { ensureOrganizations, organizationSwitchEpoch } from "../spaces/organizations";
import { askFirstBot } from "./first-bot";
import { inboxCache } from "./inbox-cache";
import { currentActiveInboxBootstrap, writeCachedAccountInbox } from "./inbox-cache-disk";
import { useInboxReads } from "./inbox-reads";
import { retainInboxValue } from "./inbox-retention";
import { beginHomeBotsRead } from "./publish-home-bots";
import { saveInbox } from "./saved-chats";
import { useInboxLoader } from "./use-inbox-loader";
import { useSpaceOrder } from "./use-space-order";

/** The account this launch has saved its language to (see the inbox load). */
let localeReportedFor: string | null = null;

/** Runs one-time passkey, support, and rating prompts only while the inbox is visible and ready. */
export function useInboxPrompts(visible: boolean, userId: string | undefined) {
  useFocusEffect(
    useCallback(() => {
      if (!visible || !userId || isPaywallShown()) return;
      let active = true;
      void bestEffort(
        "inbox prompts",
        (async () => {
          if (await offerPasskeyOnce(userId, () => active && !isPaywallShown())) return;
          if (await offerSelfHostedSupportOnce(() => active && !isPaywallShown())) return;
          await askForReviewIfDue(() => active && !isPaywallShown());
        })(),
      );
      return () => {
        active = false;
      };
    }, [visible, userId]),
  );
}

/** The inbox's chats, Spaces, and account, and the load that fetches them. */
export function useInbox(spaceActionRef: RefObject<{ busy: boolean; recoveryId: string | null }>) {
  const { t } = useLingui();
  const [bootstrap] = useState(() => currentActiveInboxBootstrap());
  const [bots, setBots] = useState<MobileBot[]>(() => bootstrap?.bots ?? []);
  const [groups, setGroups] = useState<MobileGroup[]>(() => bootstrap?.groups ?? []);
  const [botSections, setBotSections] = useState<MobileBotSection[]>(
    () => bootstrap?.botSections ?? [],
  );
  const [spaces, setSpaces] = useState<MobileSpace[]>(() => bootstrap?.spaces ?? []);
  // A cached inbox has no avatar set; the live load fills it in for the New bot preview.
  const [me, setMe] = useState<
    | (Pick<MobileMe, "userId" | "spaceId" | "name"> &
        Partial<
          Pick<MobileMe, "botAvatarSet" | "labs" | "accountCreatedAt" | "dismissedChangelogIds">
        >)
    | null
  >(() => bootstrap?.me ?? null);
  const [error, setError] = useState<string | null>(null);
  // Kept apart from action errors so a failed action never borrows the load's title.
  const [inboxLoading, setInboxLoading] = useState(false);
  const [loadFailure, setLoadFailure] = useState<{ kind: LoadFailureKind; message: string } | null>(
    null,
  );
  const [refreshing, setRefreshing] = useState(false);

  // While the server makes a new account's first bot, the empty inbox offers no New bot.
  const [creatingFirstBot, setCreatingFirstBot] = useState(false);
  const [badgeLoad, setBadgeLoad] = useState<{ generation: number } | null>(null);
  const inboxRequestId = useRef(0);
  const inboxLoaded = useRef(false);

  const { unreadOverrides, dispatch } = useInboxReads();
  const fetchBots = useCallback(async () => {
    const badgeGeneration = appBadgeGeneration();
    if (spaceActionRef.current.busy || spaceActionRef.current.recoveryId) return;
    const requestId = ++inboxRequestId.current;
    dispatch({ type: "refreshStarted" });
    const apiBase = currentApiBase();
    const generation = currentSessionGeneration();
    const organization = organizationSwitchEpoch();
    const selection = currentSpaceSelectionGeneration();
    const publish = beginHomeBotsRead();
    const sameSession = () =>
      generation === currentSessionGeneration() &&
      organization === organizationSwitchEpoch() &&
      apiBase === currentApiBase();
    const isCurrent = () => requestId === inboxRequestId.current && sameSession();
    const knownUserId = currentSessionAccount(apiBase)?.userId;
    const startCacheKey = knownUserId ? accountKey({ apiBase, userId: knownUserId }) : null;
    const startCacheEpoch = startCacheKey ? inboxCache.syncStart(startCacheKey) : null;
    let committedLive = false;
    setError(null);
    setInboxLoading(true);
    try {
      const [navigation, nextMe] = await Promise.all([
        rpc("spaces/list", { inbox: true }),
        rpc("me"),
      ]);
      if (!isCurrent()) return;
      if (!(await acceptInboxSpace(selection, navigation.current.id, nextMe.spaceId))) {
        // Selecting the same space changes its generation without reconnecting the roster stream.
        if (isCurrent() && selection !== currentSpaceSelectionGeneration()) void loadBots();
        return;
      }
      if (!isCurrent() || navigation.current.id !== selectedSpaceId()) return;
      dispatch({ type: "refreshed" });
      publish(navigation);
      setIncomingCallRoster(navigation);
      const cacheKey = accountKey({ apiBase, userId: nextMe.userId });
      const cacheEpoch =
        startCacheKey === cacheKey && startCacheEpoch !== null
          ? startCacheEpoch
          : inboxCache.epoch(cacheKey);
      committedLive = inboxCache.commitLive(cacheKey, cacheEpoch, {
        active: {
          apiBase,
          userId: nextMe.userId,
          spaceId: navigation.current.id,
          bots: navigation.current.bots,
          groups: navigation.current.groups,
          botSections: navigation.current.botSections,
          spaces: navigation.spaces,
          me: nextMe,
          savedAt: Date.now(),
        },
      });
      if (committedLive) writeCachedAccountInbox({ apiBase, userId: nextMe.userId }, cacheEpoch);
      setBots((current) => retainInboxValue(current, navigation.current.bots));
      setBotSections((current) => retainInboxValue(current, navigation.current.botSections));
      setGroups((current) => retainInboxValue(current, navigation.current.groups));
      setSpaces((current) => retainInboxValue(current, navigation.spaces));
      setMe((current) => retainInboxValue(current, nextMe));
      // Seed shared React Query caches so opening chats or settings avoids redundant fetches.
      queryClient.setQueryData(rpcQuery("me").queryKey, nextMe);
      queryClient.setQueryData(accountRpcQuery("me").queryKey, nextMe);
      queryClient.setQueryData(rpcQuery("bots/list").queryKey, navigation.current.bots);
      queryClient.setQueryData(rpcQuery("groups/list").queryKey, navigation.current.groups);
      // Emails follow the app's language, so the account keeps the one this app runs in. Once
      // per account and launch: polls must not undo a language picked on another device since.
      // A server that predates it leaves `locale` out.
      if (localeReportedFor !== nextMe.userId && nextMe.locale !== undefined) {
        localeReportedFor = nextMe.userId;
        if (nextMe.locale !== getActiveUiLocale()) {
          void reportUiLocale(getActiveUiLocale, (locale) =>
            rpc("preferences/update", { locale }),
          ).catch(() => undefined);
        }
      }
      void checkDeviceTimezone(
        nextMe.userId,
        nextMe.timezone,
        () => generation === currentSessionGeneration() && apiBase === currentApiBase(),
      ).catch(() => undefined);
      inboxLoaded.current = true;
      void ensureOrganizations();
      setBadgeLoad({ generation: badgeGeneration });
      setLoadFailure(null);
      if (needsFirstBot(navigation)) {
        setCreatingFirstBot(true);
        void askFirstBot(`${apiBase}:${generation}:${nextMe.userId}:${navigation.current.id}`, () =>
          rpc("onboarding/firstBot"),
        )
          .then(async (botId) => {
            if (botId && sameSession()) await loadBots();
          })
          .finally(() => setCreatingFirstBot(false));
      }
      saveInbox(
        {
          apiBase,
          userId: nextMe.userId,
          spaceId: navigation.current.id,
          sessionGeneration: generation,
          selectionId: selectedSpaceId(),
        },
        navigation,
        nextMe,
      );
      return true;
    } catch (err) {
      if (!isCurrent()) return;
      setLoadFailure({
        kind: loadFailureKind(err),
        message: errorText(err, t`Could not load bots`),
      });
      // False when the server refused rather than failed: asking again only polls it.
      return isRetryableError(err);
    } finally {
      if (!committedLive && startCacheKey && startCacheEpoch !== null) {
        inboxCache.syncFail(startCacheKey, startCacheEpoch);
      }
      if (requestId === inboxRequestId.current) setInboxLoading(false);
    }
  }, []);

  const loadBots = useInboxLoader(fetchBots);

  /** Makes a read already on its way stale, so it is neither shown nor saved. */
  const dropReads = useCallback(() => {
    inboxRequestId.current += 1;
  }, []);
  useEffect(() => dropReads, [dropReads]);

  const refreshBots = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadBots();
    } finally {
      setRefreshing(false);
    }
  }, [loadBots]);

  const { spaces: shownSpaces, moveSpace } = useSpaceOrder({
    spaces,
    setSpaces,
    loadBots,
    dropReads,
    onFailed: (err) => Alert.alert(t`Could not move space`, errorText(err, t`Try again.`)),
  });

  return {
    bots,
    unreadOverrides,
    setBots,
    groups,
    setGroups,
    botSections,
    setBotSections,
    spaces: shownSpaces,
    setSpaces,
    moveSpace,
    me,
    setMe,
    error,
    setError,
    inboxLoading,
    loadFailure,
    refreshing,
    creatingFirstBot,
    badgeLoad,
    inboxRequestId,
    inboxLoaded,
    loadBots,
    refreshBots,
  };
}
