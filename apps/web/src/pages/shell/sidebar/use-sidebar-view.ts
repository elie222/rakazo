import { useLingui } from "@lingui/react/macro";
import type { Bot, BotSection, Group, Me, Space } from "@rakazo/contracts";
import { chatSnoozed, inboxView } from "@rakazo/core";
import type { RefObject } from "react";
import { useEffect, useMemo, useState } from "react";
import { useDesktopBadge } from "../../../lib/platform/use-desktop-badge";
import {
  readBotsSidebarCollapsed,
  writeBotsSidebarCollapsed,
} from "../../../lib/preferences/bots-sidebar-pref";
import type { SnoozedChat } from "./snoozed-chats";
import { countUnreadChats, sidebarGroupsForSpaces, unifiedSidebarGroups } from "./space-sidebar";
import { useDesktopRecentBots } from "./use-desktop-recent-bots";
import { usePortraitComposerSidebar } from "./use-portrait-composer-sidebar";
import type { SpaceRoster } from "./use-space-roster";

/**
 * What the sidebar shows: whether it is collapsed, every space's chats grouped for the roster, the
 * snoozed ones, and the unread count on the Dock badge.
 */
export function useSidebarView({
  filter,
  roster: { rosterRefreshed, retryTray },
  setFilter,
  userId,
  isMobile,
  bootstrapMe,
  spaces,
  bots,
  groups,
  botSections,
  searchQuery,
  now,
  openSpaceChat,
  chatKey = null,
}: {
  roster: Pick<SpaceRoster, "rosterRefreshed" | "retryTray">;
  filter: string | null;
  setFilter: (value: string | null) => void;
  userId: string | undefined;
  isMobile: boolean;
  bootstrapMe: Me | null | undefined;
  spaces: Space[];
  bots: Bot[];
  groups: Group[];
  botSections: BotSection[];
  searchQuery: string;
  now: number;
  openSpaceChat: RefObject<(spaceId: string, path: string) => void>;
  chatKey?: string | null;
}) {
  const { t } = useLingui();
  // Read while rendering, so returning to chats does not animate the sidebar shut.
  const [collapsed, setCollapsed] = useState(() => readBotsSidebarCollapsed(userId));
  const [collapsedFor, setCollapsedFor] = useState(userId);
  if (collapsedFor !== userId) {
    setCollapsedFor(userId);
    setCollapsed(readBotsSidebarCollapsed(userId));
  }
  function setCollapsedPref(next: boolean) {
    setCollapsed(next);
    writeBotsSidebarCollapsed(userId, next);
  }
  const portraitComposer = usePortraitComposerSidebar(
    !isMobile,
    collapsed,
    setCollapsedPref,
    chatKey,
  );
  const mini = collapsed && !isMobile && !portraitComposer.hidden;

  const sidebarSpaces = useMemo<Space[]>(
    () =>
      spaces.length > 0
        ? spaces.map((space) =>
            space.id === bootstrapMe?.spaceId ? { ...space, bots, groups, botSections } : space,
          )
        : bootstrapMe
          ? [
              {
                id: bootstrapMe.spaceId,
                name: "Personal",
                isDefault: true,
                hasContent: true,
                canRename: false,
                canDelete: false,
                bots,
                groups,
                botSections,
                externalConversations: [],
              },
            ]
          : [],
    [bootstrapMe, botSections, bots, groups, spaces],
  );
  const inbox = useMemo(
    () => inboxView(sidebarSpaces, mini ? null : filter),
    [sidebarSpaces, mini, filter],
  );
  useEffect(() => {
    if (
      // A revisited Space can still show an older set of organizations.
      rosterRefreshed &&
      filter &&
      spaces.length &&
      (inbox.options.length < 2 || !inbox.options.some(({ value }) => value === filter))
    )
      setFilter(null);
  }, [rosterRefreshed, filter, spaces.length, inbox.options, setFilter]);
  const sidebarGroups = useMemo(() => {
    const sections = sidebarGroupsForSpaces(
      inbox.spaces,
      mini ? "" : searchQuery,
      { pinned: t`Pinned`, unassigned: t`Unassigned` },
      now,
    );
    if (!inbox.labels.size) return sections;
    return unifiedSidebarGroups<Space["bots"][number], Space["groups"][number]>(
      sections,
      inbox.spaces,
    );
  }, [inbox, searchQuery, mini, t, now]);
  // The Dock badge ignores the roster search box: a filter must not hide unread chats.
  const unreadChatCount = useMemo(
    () => countUnreadChats(sidebarGroupsForSpaces(sidebarSpaces, "", undefined, now)),
    [sidebarSpaces, now],
  );
  useDesktopBadge(userId ? unreadChatCount : 0);
  useDesktopRecentBots(sidebarSpaces, userId, now, openSpaceChat, retryTray);
  const snoozed: SnoozedChat[] = inbox.spaces.flatMap((space) => [
    ...space.bots
      .filter((chat) => chatSnoozed(chat, now))
      .map((chat) => ({ kind: "bot" as const, chat, origin: inbox.labels.get(space.id) })),
    ...space.groups
      .filter((chat) => chatSnoozed(chat, now))
      .map((chat) => ({ kind: "group" as const, chat, origin: inbox.labels.get(space.id) })),
  ]);

  return {
    collapsed: portraitComposer.collapsed,
    hidden: portraitComposer.hidden,
    reveal: portraitComposer.reveal,
    setCollapsed,
    setCollapsedPref: portraitComposer.setCollapsed,
    mini,
    sidebarGroups,
    snoozed,
    inbox,
  };
}
