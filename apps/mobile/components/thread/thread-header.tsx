import { useLingui } from "@lingui/react/macro";
import { useRoute, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";
import type { MobileBot } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { useReferral } from "../../lib/billing/referral";
import { restoreArchivedBot } from "../../lib/bots/bot-lifecycle";
import { notifyArchivedChatsChanged } from "../../lib/inbox/archived/archived-chats";
import { useMobileTokens } from "../../lib/native/native";
import { chatTitleRoute } from "../../lib/navigation/chat-settings-route";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { rpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { onConversationCleared } from "../../lib/thread/conversation-cleared";
import { threadEdgeOptions } from "../../lib/thread/scroll/thread-edges";
import { useBotProfileActions } from "../bots/bot-profile-menu";
import type { ChatTitle } from "./header/chat-header-title";
import { publishChatTitle } from "./header/chat-header-title";
import { chatMenuLead, threadHeaderRight } from "./header/thread-header-right";

/**
 * The chat's navigation header: its title (which opens the bot's profile), group settings
 * or the bot's "…" menu, the split-view inbox toggle, and Restore for an archived
 * bot.
 */
export function useThreadHeader({
  threadId,
  botId,
  groupId,
  inGroup,
  readOnly,
  displayName,
  titleBot,
  titleName,
  groupMembers,
  currentBotStatus,
  canManageAccess,
  composingBots,
  onCleared,
  sideThreadId,
  onShowPins,
  onShowCart,
  cartCount,
}: {
  botId?: string;
  threadId?: string;
  groupId?: string;
  inGroup: boolean;
  readOnly: boolean;
  displayName?: string;
  /** The chat's bot, or the inbox's copy of it until the chat's roster arrives. */
  titleBot?: ChatTitle["bot"];
  titleName?: string;
  groupMembers?: ChatTitle["members"];
  currentBotStatus?: MobileBot["status"];
  canManageAccess?: boolean;
  /** Bots writing reply text right now, comma-separated. */
  composingBots: string;
  /** Runs once the server has cleared the conversation, from the bot's profile. */
  onCleared: () => void;
  sideThreadId?: string;
  onShowPins?: () => void;
  onShowCart?: () => void;
  cartCount?: number;
}) {
  const { foreground } = useMobileTokens();
  const { t } = useLingui();
  useScreenHeader({ title: displayName || t`Thread` });
  // This screen's own route: its header title reads what this screen publishes, by key.
  const route = useRoute();
  const router = useRouter();
  const [restoring, setRestoring] = useState(false);
  const canInvite = Boolean(useReferral());
  // The actions are fresh each render. The header rebuilds only when a label changes (Export
  // chat while exporting), not on every transcript update; a press runs the latest action.
  // Duplicate stays on the profile: it closes every screen first, which in split view would
  // take the chat list with it.
  const latestActions = useBotProfileActions(botId ?? "", titleName || displayName || "", {
    canManageAccess: canManageAccess ?? true,
  }).filter((action) => action.id !== "duplicate");
  const profileActionsRef = useRef(latestActions);
  profileActionsRef.current = latestActions;
  const actionLabels = latestActions.map((action) => action.text).join("\n");
  const profileActions = useMemo(
    () =>
      actionLabels.split("\n").map((_, index) => {
        const action = profileActionsRef.current[index]!;
        return {
          ...action,
          onPress: () => profileActionsRef.current[index]?.onPress(),
        };
      }),
    [actionLabels],
  );

  const { data: pages } = useScreenQuery(
    rpcQuery("pages/chatPins", groupId ? { groupId } : { botId }),
    {
      enabled: !sideThreadId && Boolean(botId || groupId),
    },
  );
  const showPins = useRef(onShowPins);
  showPins.current = onShowPins;
  const hasPins = Boolean(onShowPins);
  const showCart = useRef(onShowCart);
  showCart.current = onShowCart;
  const hasCart = Boolean(onShowCart);

  const cleared = useRef(onCleared);
  cleared.current = onCleared;
  useEffect(
    () =>
      onConversationCleared((clearedBotId) => {
        if (clearedBotId === botId) cleared.current();
      }),
    [botId],
  );

  // The route draws the title from the screen's first frame; the chat feeds it its own data.
  const titleComposing = Boolean(botId) && composingBots.split(",").includes(botId ?? "");
  useLayoutEffect(
    () =>
      publishChatTitle(route.key, {
        bot: titleBot,
        status: currentBotStatus,
        composing: titleComposing,
        name: titleName,
        members: groupMembers,
        // The title opens the bot's profile in a one-to-one chat, the group's settings in a group.
        opens: chatTitleRoute({ groupId, botId, name: titleName, readOnly }),
      }),
    [
      route.key,
      botId,
      groupId,
      readOnly,
      titleBot,
      currentBotStatus,
      titleComposing,
      titleName,
      groupMembers,
    ],
  );

  const restoreConversation = useCallback(async () => {
    if (!botId || restoring) return;
    setRestoring(true);
    try {
      await restoreArchivedBot(botId);
      notifyArchivedChatsChanged();
      router.setParams({ readOnly: "0" });
    } catch (cause) {
      Alert.alert(t`Could not restore bot`, errorText(cause, t`Try again.`));
    } finally {
      setRestoring(false);
    }
  }, [botId, restoring, router, t]);

  return useMemo(
    () => ({
      headerTitleAlign: "center" as const,
      ...threadEdgeOptions(),
      ...threadHeaderRight({
        pinnedPages: !sideThreadId
          ? pages?.map((page) => ({
              id: `page-${page.id}`,
              text: page.title,
              icon: "pin",
              onPress: () => router.push({ pathname: "/page", params: { pageId: page.id } }),
            }))
          : undefined,
        inGroup,
        readOnly,
        color: foreground,
        onGroupSettings: () =>
          router.push({ pathname: "/group-settings", params: { groupId: groupId ?? "" } }),
        onShowPins: hasPins ? () => showPins.current?.() : undefined,
        cart: hasCart ? { count: cartCount ?? 0, onPress: () => showCart.current?.() } : undefined,
        menu:
          botId && !inGroup && !readOnly
            ? [
                ...chatMenuLead(router, {
                  canInvite,
                  threadId,
                  botId,
                  name: titleName ?? "",
                  onShowPins: hasPins ? () => showPins.current?.() : undefined,
                }),
                ...profileActions,
              ]
            : undefined,
        restore:
          readOnly && (canManageAccess ?? true)
            ? { onPress: () => void restoreConversation(), pending: restoring }
            : undefined,
      }),
    }),
    [
      inGroup,
      readOnly,
      foreground,
      router,
      groupId,
      canInvite,
      botId,
      threadId,
      pages,
      sideThreadId,
      hasPins,
      hasCart,
      cartCount,
      restoreConversation,
      restoring,
      titleName,
      profileActions,
    ],
  );
}
