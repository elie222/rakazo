import { useLingui } from "@lingui/react/macro";
import { isRetryableError, reportUiLocale } from "@rakazo/core";
import { useRouter } from "expo-router";
import type { RefObject } from "react";
import { useCallback, useRef, useState } from "react";
import { currentApiBase, rpc, selectedSpaceId } from "../api/api";
import { selectInitialSpace } from "../api/api-server";
import type {
  MobileBot,
  MobileBotSection,
  MobileGroup,
  MobileMe,
  MobileSpace,
} from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import type { LoadFailureKind } from "../api/user-error";
import { errorText, loadFailureKind } from "../api/user-error";
import { isPaywallShown } from "../billing/billing";
import { forgetReferrals, rememberReferral } from "../billing/referral";
import { checkDeviceTimezone } from "../i18n/device-timezone";
import { getActiveUiLocale } from "../i18n/i18n";
import { appBadgeGeneration } from "../notifications/app-badge";
import { ensureOrganizations } from "../spaces/organizations";
import { askFirstBot, needsFirstBot } from "./first-bot";
import { retainInboxValue } from "./inbox-retention";
import { saveInbox } from "./saved-chats";

/**
 * What the sections list is checked against while section moves are saved: the order the server
 * last confirmed per space (`""` for no explicit selection), and a count of moves made so far,
 * which tells a read that was already on its way when a move was made.
 */
export type SectionTruth = {
  confirmed: Map<string, MobileBotSection[]>;
  moves: number;
};

/** The account this launch has saved its language to (see the inbox load). */
let localeReportedFor: string | null = null;

/** The inbox's chats, Spaces, and account, and the load that fetches them. */
export function useInbox(spaceActionRef: RefObject<{ busy: boolean; recoveryId: string | null }>) {
  const { t } = useLingui();
  const router = useRouter();
  const [bots, setBots] = useState<MobileBot[]>([]);
  const [groups, setGroups] = useState<MobileGroup[]>([]);
  const [botSections, setBotSections] = useState<MobileBotSection[]>([]);
  const [spaces, setSpaces] = useState<MobileSpace[]>([]);
  // A cached inbox has no avatar set; the live load fills it in for the New bot preview.
  const [me, setMe] = useState<
    (Pick<MobileMe, "userId" | "spaceId" | "name"> & Partial<Pick<MobileMe, "botAvatarSet">>) | null
  >(null);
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
  // Spaces whose section order is being saved: a read of the roster meanwhile would show the
  // older order, and the next move would build on it.
  const sectionSaves = useRef(new Set<string>());
  const sectionTruth = useRef<SectionTruth>({ confirmed: new Map(), moves: 0 });

  const loadBots = useCallback(async () => {
    const badgeGeneration = appBadgeGeneration();
    if (spaceActionRef.current.busy || spaceActionRef.current.recoveryId) return;
    const requestId = ++inboxRequestId.current;
    const movesAtStart = sectionTruth.current.moves;
    const apiBase = currentApiBase();
    const generation = currentSessionGeneration();
    setError(null);
    setInboxLoading(true);
    try {
      const [navigation, nextMe] = await Promise.all([rpc("spaces/list"), rpc("me")]);
      if (
        requestId !== inboxRequestId.current ||
        generation !== currentSessionGeneration() ||
        apiBase !== currentApiBase()
      )
        return;
      if (!(await selectInitialSpace(nextMe.spaceId))) {
        throw new Error(t`Could not save the default space`);
      }
      if (
        requestId !== inboxRequestId.current ||
        generation !== currentSessionGeneration() ||
        apiBase !== currentApiBase()
      )
        return;
      if (!nextMe.billingEnabled) forgetReferrals();
      else {
        // Filed under the Space it was fetched for, so a late answer never shows in another.
        const spaceId = selectedSpaceId();
        void rpc("billing/status")
          .then((billing) => {
            const current =
              requestId === inboxRequestId.current &&
              generation === currentSessionGeneration() &&
              apiBase === currentApiBase();
            // Only while this session is still the live one: a reply after sign-out must not
            // restore the previous owner's link.
            if (current) rememberReferral(spaceId, billing.referral);
            if (current && billing.funding !== undefined && !billing.access && !isPaywallShown())
              router.push("/paywall");
          })
          .catch(() => undefined);
      }
      setBots((current) => retainInboxValue(current, navigation.current.bots));
      // Not while this space's order is being saved, nor from a read that began before the
      // latest move: either would show an order the user has moved on from.
      const sectionSpace = selectedSpaceId() ?? "";
      if (!sectionSaves.current.has(sectionSpace) && sectionTruth.current.moves === movesAtStart) {
        sectionTruth.current.confirmed.set(sectionSpace, navigation.current.botSections);
        setBotSections((current) => retainInboxValue(current, navigation.current.botSections));
      }
      setGroups((current) => retainInboxValue(current, navigation.current.groups));
      setSpaces((current) => retainInboxValue(current, navigation.spaces));
      setMe((current) => retainInboxValue(current, nextMe));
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
            if (botId && generation === currentSessionGeneration() && apiBase === currentApiBase())
              await loadBots();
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
      if (
        requestId !== inboxRequestId.current ||
        generation !== currentSessionGeneration() ||
        apiBase !== currentApiBase()
      )
        return;
      setLoadFailure({
        kind: loadFailureKind(err),
        message: errorText(err, t`Could not load bots`),
      });
      // False when the server refused rather than failed: asking again only polls it.
      return isRetryableError(err);
    } finally {
      if (requestId === inboxRequestId.current) setInboxLoading(false);
    }
  }, []);

  const refreshBots = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadBots();
    } finally {
      setRefreshing(false);
    }
  }, [loadBots]);

  return {
    bots,
    setBots,
    groups,
    setGroups,
    botSections,
    setBotSections,
    spaces,
    setSpaces,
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
    sectionSaves,
    sectionTruth,
    loadBots,
    refreshBots,
  };
}
