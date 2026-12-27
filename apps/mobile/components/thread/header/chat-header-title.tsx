import { useLingui } from "@lingui/react/macro";
import type { SpaceBot } from "@rakazo/contracts";
import { displayName as safeDisplayName } from "@rakazo/core";
import { useNavigation, useRouter } from "expo-router";
import { useContext, useSyncExternalStore } from "react";
import { I18nManager, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MobileBot, MobileGroup } from "../../../lib/api/mobile-types";
import { AvatarScreenFocus } from "../../../lib/bots/avatar-life";
import { InboxBesideContext } from "../../../lib/layout/side-insets";
import { useThemedStyles } from "../../../lib/native/native";
import type { ChatTitleRoute } from "../../../lib/navigation/chat-settings-route";
import { chatTitleRoute } from "../../../lib/navigation/chat-settings-route";
import { useInboxBot, useInboxGroup } from "../../../lib/search/search-inbox";
import { threadHeaderSidePadding } from "../../../lib/thread/scroll/thread-edges";
import { GlassSurface } from "../../native/glass-surface";
import { CHAT_TITLE_AVATAR_SIZE, ChatTitleAvatar } from "./chat-title-avatar";
import { ChatTitleLabel } from "./chat-title-label";
import { GroupSeats } from "./group-seats";
import { createThreadHeaderStyles } from "./thread-header-styles";

/** What an open chat shows in its title, once it has loaded its own data. */
export type ChatTitle = {
  bot: MobileBot | SpaceBot | undefined;
  status: string | undefined;
  composing: boolean;
  /** The chat's name, or undefined while only a placeholder is known. */
  name: string | undefined;
  /** Where tapping the title goes, or null when it opens nothing. */
  opens: ChatTitleRoute | null;
  /** A group's members, in order, for its title. */
  members?: MobileGroup["members"];
};

/** The route params a chat screen opens with. */
export type ChatTitleParams = {
  chainId?: string;
  threadId?: string;
  botId?: string;
  groupId?: string;
  name?: string;
  readOnly?: string;
};

// The open chat screens' titles, by screen (route key): two screens of the same chat, as during
// a push, a pop or a cancelled swipe back, each keep their own. A chat publishes its title here
// instead of replacing its header title, so the native title view is set once, when the screen
// is created.
const titles = new Map<string, ChatTitle>();
const listeners = new Set<() => void>();

/** Publishes a chat screen's title; returns the call that withdraws it when the screen goes. */
export function publishChatTitle(routeKey: string, title: ChatTitle): () => void {
  titles.set(routeKey, title);
  for (const listener of listeners) listener();
  return () => {
    if (titles.get(routeKey) !== title) return;
    titles.delete(routeKey);
    for (const listener of listeners) listener();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * A chat's title capsule: its avatar (or the avatar's reserved place) and name, opening the
 * bot's profile in a one-to-one chat and the group's settings in a group. The chat route renders
 * it from the screen's first native header, from the route params and the inbox's copy of the
 * bot, until the open chat publishes its own data.
 */
export function ChatHeaderTitle({
  routeKey,
  params,
}: {
  routeKey: string;
  params: ChatTitleParams;
}) {
  const { t } = useLingui();
  const router = useRouter();
  // The native header is mounted beside the screen, outside the stack's AvatarScreenFocus, so its
  // avatar takes the route's focus from here and stops when another screen covers the chat.
  const navigation = useNavigation();
  const styles = useThemedStyles(createThreadHeaderStyles);
  const insets = useSafeAreaInsets();
  const besideInbox = useContext(InboxBesideContext);
  const sidePadding = threadHeaderSidePadding(insets, {
    besideInbox,
    rtl: I18nManager.isRTL,
  });
  const published = useSyncExternalStore(subscribe, () => titles.get(routeKey));
  const inboxBot = useInboxBot(params.botId);
  const inboxGroup = useInboxGroup(params.groupId);
  const inGroup = Boolean(params.groupId);
  const title: ChatTitle = published ?? {
    bot: inboxBot,
    status: inboxBot?.status,
    composing: false,
    name: params.name || inboxBot?.name,
    opens: chatTitleRoute({
      groupId: params.groupId,
      botId: params.botId,
      name: params.name || inboxBot?.name,
      readOnly: params.readOnly === "1",
    }),
  };
  // A group seats its members from the inbox's copy until the chat has loaded its own.
  const members = inGroup ? (title.members ?? inboxGroup?.members) : undefined;
  const label = safeDisplayName(title.name, inGroup ? t`Group` : t`Bot`) || t`Thread`;
  const opens = title.opens;
  const pill = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={params.chainId ? t`${label}, Thread` : label}
      accessibilityHint={opens ? (inGroup ? t`Group settings` : t`Profile`) : undefined}
      disabled={!opens}
      onPress={() => {
        if (opens) router.push(opens);
      }}
    >
      <GlassSurface style={styles.titleCapsule} fallbackStyle={styles.titleCapsuleFill}>
        {!inGroup && params.botId ? (
          <AvatarScreenFocus navigation={navigation}>
            <ChatTitleAvatar bot={title.bot} status={title.status} composing={title.composing} />
          </AvatarScreenFocus>
        ) : null}
        {inGroup ? <GroupSeats members={members ?? []} size={CHAT_TITLE_AVATAR_SIZE} /> : null}
        <ChatTitleLabel label={label} placeholder={!title.name} style={styles.title} />
        {params.chainId ? <Text numberOfLines={1} style={styles.replies}>{t`Thread`}</Text> : null}
      </GlassSurface>
    </Pressable>
  );
  return sidePadding.paddingStart || sidePadding.paddingEnd ? (
    <View pointerEvents="box-none" style={sidePadding}>
      {pill}
    </View>
  ) : (
    pill
  );
}
