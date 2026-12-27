import type { MenuAction } from "@expo/ui/community/menu";
import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { useCallback } from "react";
import type { PressableProps } from "react-native";
import { Platform, Text, View } from "react-native";
import type { MobileBot, MobileBotSection, MobileGroup } from "../../lib/api/mobile-types";
import type { ResolvedAppearance } from "../../lib/appearance/appearance";
import { AvatarRow } from "../../lib/bots/avatar-life";
import type { InboxItem, InboxSpace } from "../../lib/inbox/inbox-spaces";
import { canDeleteInboxSpace, inboxItemKey, spaceHeadingKey } from "../../lib/inbox/inbox-spaces";
import type { useInboxChatActions } from "../../lib/inbox/use-inbox-chat-actions";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import type { NativeRowMenu } from "../native/native-row";
import { NativeRow } from "../native/native-row";
import { NativeSymbol } from "../native/native-symbol";
import { DragSafePressable } from "../ui/drag-safe-pressable";
import {
  ArchivedChatsRow,
  BotRow,
  GroupRow,
  PinnedTiles,
  SectionChevron,
  SectionToggle,
} from "./inbox-rows";
import { createInboxStyles } from "./inbox-styles";

// Swipe actions and the context menu are iOS list behaviour; other platforms keep the long-press
// sheet.
export const SWIPE_ROWS = Platform.OS === "ios";

type ChatActions = ReturnType<typeof useInboxChatActions>;
// One empty list, so a row with no sections keeps its memoized render.
const NO_SECTIONS: MobileBotSection[] = [];

/**
 * Stands where the rows would be in a Space with no chats, and opens the same New bot screen.
 *
 * The button spans the row at a fixed height: it is hosted inside a native list row, which
 * measures it through the row, and left to its own content it collapses to a tall, icon-only
 * pill on iOS.
 */
export function InboxNewBot({ onPress }: { onPress: () => void }) {
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  return (
    <View style={styles.newBot}>
      <NativeActionButton
        label={t`New bot`}
        icon={{ ios: "plus", android: "add" }}
        fill
        style={styles.newBotButton}
        onPress={onPress}
      />
    </View>
  );
}

/** The end of the inbox list: New bot while no Space has a chat, then the archived chats. */
export function InboxListFooter({
  onNewBot,
  archivedCount,
  organizationId,
}: {
  onNewBot?: () => void;
  archivedCount: number;
  organizationId?: string;
}) {
  const router = useRouter();
  return (
    <>
      {onNewBot ? <InboxNewBot onPress={onNewBot} /> : null}
      <ArchivedChatsRow
        count={archivedCount}
        onPress={() =>
          router.push(
            organizationId
              ? { pathname: "/archived-bots", params: { organizationId } }
              : "/archived-bots",
          )
        }
      />
    </>
  );
}

type HeadingMenu = NativeRowMenu & {
  /** The Android "…" button's accessible name. */
  label: string;
};

/**
 * A heading's menu: a long press on the heading on iOS, as with the chat rows, and a "…" menu on
 * Android, even for one action. The trigger is sized: an unsized one can collapse to zero width.
 */
export function HeadingWithMenu({
  space,
  menu,
  appearance,
  children,
}: {
  /** A space heading, which has its own row style. */
  space?: boolean;
  menu?: HeadingMenu;
  appearance: ResolvedAppearance;
  children: (press: HeadingPress) => ReactNode;
}) {
  const styles = useThemedStyles(createInboxStyles);
  const row = space ? styles.spaceHeading : styles.sectionHeadingRow;
  const plain = <View style={row}>{children({})}</View>;
  if (!menu) return Platform.OS === "ios" ? <NativeRow>{plain}</NativeRow> : plain;
  if (Platform.OS === "ios")
    return (
      <NativeRow menu={menu}>
        <View style={row}>
          {children({
            // Holding for the menu must not also count as a tap when the finger lifts.
            onLongPress: holdForMenu,
            // Screen readers reach the long-press menu's items through the heading.
            accessibilityActions: menu.actions
              .filter((action) => !action.disabled)
              .map((action) => ({ name: action.id, label: action.title })),
            onAccessibilityAction: (event) => menu.onAction(event.nativeEvent.actionName),
          })}
        </View>
      </NativeRow>
    );
  const actions: MenuAction[] = menu.actions.map((action) => ({
    id: action.id,
    title: action.title,
    image: action.image,
    attributes: { destructive: action.destructive, disabled: action.disabled },
  }));
  return (
    <View style={row}>
      {children({})}
      <MenuView
        actions={actions}
        colorScheme={appearance}
        onPressAction={({ nativeEvent }) => menu.onAction(nativeEvent.event)}
      >
        <View
          accessibilityLabel={menu.label}
          accessibilityRole="button"
          style={styles.spaceActions}
        >
          <NativeSymbol ios="ellipsis" android="ellipsis-horizontal" size={20} />
        </View>
      </MenuView>
    </View>
  );
}

const holdForMenu = () => undefined;

/** What a heading's own pressable takes from its menu. */
type HeadingPress = Pick<
  PressableProps,
  "onLongPress" | "accessibilityActions" | "onAccessibilityAction"
>;

function SpaceHeading({
  title,
  hasGuests,
  selected,
  busy,
  onPress,
  collapsed,
  count,
  onToggle,
  menu,
  appearance,
}: {
  title: string;
  /** Someone from outside the Space's organization belongs to it. */
  hasGuests: boolean;
  selected: boolean;
  busy: boolean;
  /** Selects the Space. */
  onPress: () => void;
  /** Omitted when the Space has no rows under its heading to fold. */
  collapsed?: boolean;
  count?: number;
  /** Folds or unfolds the Space's chats, from the chevron at the row's end. */
  onToggle?: () => void;
  menu?: HeadingMenu;
  appearance: ResolvedAppearance;
}) {
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  return (
    <HeadingWithMenu space menu={menu} appearance={appearance}>
      {(press) => (
        <>
          <DragSafePressable
            accessibilityRole="button"
            // The globe is drawn only; its meaning is read with the Space's name.
            accessibilityLabel={hasGuests ? `${title}, ${t`Shared with guests`}` : title}
            accessibilityState={{ selected, disabled: busy }}
            disabled={busy}
            onPress={onPress}
            {...press}
            style={({ pressed }) => [styles.spaceSelect, pressed && styles.rowPressed]}
          >
            <View style={styles.spaceTitleRow}>
              {hasGuests ? (
                <NativeSymbol
                  ios="globe"
                  android="globe-outline"
                  size={13}
                  color={native.secondaryLabel}
                />
              ) : null}
              <Text style={styles.spaceTitle} numberOfLines={1}>
                {title}
              </Text>
            </View>
          </DragSafePressable>
          {onToggle && collapsed !== undefined ? (
            <DragSafePressable
              accessibilityRole="button"
              accessibilityLabel={
                collapsed ? t`Expand ${ph({ name: title })}` : t`Collapse ${ph({ name: title })}`
              }
              accessibilityState={{ expanded: !collapsed }}
              accessibilityValue={
                collapsed && count !== undefined ? { text: String(count) } : undefined
              }
              onPress={onToggle}
              // The menu's hold covers the chevron too, so lifting after it must not fold.
              onLongPress={press.onLongPress}
              style={({ pressed }) => [styles.spaceFold, pressed && styles.rowPressed]}
            >
              {collapsed && count !== undefined ? (
                <Text style={styles.sectionCount}>{count}</Text>
              ) : null}
              <SectionChevron collapsed={collapsed} />
            </DragSafePressable>
          ) : null}
        </>
      )}
    </HeadingWithMenu>
  );
}

function SectionHeading({
  title,
  count,
  collapsed,
  onPress,
  onRename,
  onDelete,
  appearance,
}: {
  title: string;
  count?: number;
  collapsed: boolean;
  onPress: () => void;
  /** The name prompt is iOS-only, so other platforms leave this out. */
  onRename?: () => void;
  onDelete?: () => void;
  appearance: ResolvedAppearance;
}) {
  const { t } = useLingui();
  return (
    <HeadingWithMenu
      menu={
        onDelete
          ? {
              actions: [
                ...(onRename
                  ? [{ id: "rename", title: t`Rename section`, image: "pencil" as const }]
                  : []),
                { id: "delete", title: t`Delete section`, image: "trash", destructive: true },
              ],
              label: t`Section actions for ${ph({ name: title })}`,
              onAction: (id) => (id === "rename" ? onRename?.() : onDelete()),
            }
          : undefined
      }
      appearance={appearance}
    >
      {(press) => (
        <SectionToggle
          title={title}
          count={count}
          collapsed={collapsed}
          onPress={onPress}
          {...press}
        />
      )}
    </HeadingWithMenu>
  );
}

/** The inbox list's row renderer: pinned tiles, space and section headings, and chat rows. */
export function useInboxRenderItem({
  appearance,
  botAction,
  chooseInboxSpace,
  confirmDeleteSpace,
  createBotInSpace,
  day,
  now,
  deleteSection,
  editSectionFromMenu,
  groupAction,
  moveSpace,
  promptRenameSection,
  spaceId,
  openBot,
  openGroup,
  organizeBot,
  organizeFromMenu,
  organizeGroup,
  onReorderBots,
  sharing,
  snoozeChat,
  spaces,
  spaceBusy,
  spaceRecoveryId,
  toggleCollapsed,
}: Pick<
  ChatActions,
  | "botAction"
  | "groupAction"
  | "organizeFromMenu"
  | "editSectionFromMenu"
  | "deleteSection"
  | "promptRenameSection"
  | "snoozeChat"
> & {
  appearance: ResolvedAppearance;
  chooseInboxSpace: (spaceId: string) => void;
  confirmDeleteSpace: (space: InboxSpace) => void;
  createBotInSpace: (spaceId: string) => void;
  day: number;
  /** The snooze clock, so rows redraw when a chat wakes. */
  now: number;
  /** The selected space: only its section headings can be deleted. */
  spaceId: string | undefined;
  openBot: (bot: MobileBot | SpaceBot) => void;
  openGroup: (group: MobileGroup | SpaceGroup) => void;
  organizeBot: (bot: MobileBot | SpaceBot) => void;
  organizeGroup: (group: MobileGroup | SpaceGroup) => void;
  /** Enters reorder mode for bots in the inbox. */
  onReorderBots?: () => void;
  /** Moves a Space next to the Space it is placed by; undefined while a move is saving. */
  moveSpace?: (sourceId: string, targetId: string) => void;
  /** Picking a chat for an incoming share: rows only open, without menus or swipe actions. */
  sharing: boolean;
  /** The listed spaces, whose sections each chat's row menu can move it between. */
  spaces: readonly Pick<InboxSpace, "id" | "botSections">[];
  spaceBusy: boolean;
  spaceRecoveryId: string | null;
  toggleCollapsed: (key: string) => void;
}) {
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  const router = useRouter();
  const sectionsOf = useCallback(
    (chatSpaceId: string | undefined) =>
      spaces.find((space) => space.id === (chatSpaceId ?? spaceId))?.botSections ?? NO_SECTIONS,
    [spaces, spaceId],
  );
  return useCallback(
    ({ item }: { item: InboxItem }) => {
      return item.type === "pinned" ? (
        // The pinned tiles' avatars freeze with their row when it scrolls away.
        <AvatarRow id={inboxItemKey(item)}>
          <PinnedTiles
            chats={item.chats}
            onOpenBot={openBot}
            onOpenGroup={openGroup}
            onLongPressBot={SWIPE_ROWS ? undefined : organizeBot}
            onLongPressGroup={SWIPE_ROWS ? undefined : organizeGroup}
            onBotAction={botAction}
            onGroupAction={groupAction}
            sectionsOf={sectionsOf}
            onOrganize={organizeFromMenu}
            onEditSection={editSectionFromMenu}
            onSnooze={snoozeChat}
            onReorder={onReorderBots}
          />
        </AvatarRow>
      ) : item.type === "heading" ? (
        item.space ? (
          <SpaceHeading
            title={item.title}
            hasGuests={item.space.hasGuests === true}
            selected={item.space.id === spaceId}
            busy={spaceBusy}
            onPress={() => {
              if (item.space) void chooseInboxSpace(item.space.id);
            }}
            collapsed={item.collapsed}
            count={item.count}
            onToggle={
              item.collapsed === undefined
                ? undefined
                : () => {
                    if (item.space) toggleCollapsed(spaceHeadingKey(item.space.id));
                  }
            }
            menu={
              sharing
                ? undefined
                : {
                    actions: [
                      {
                        id: "new-bot",
                        title: t`New bot`,
                        image: "person.crop.circle.badge.plus",
                        disabled: spaceBusy || !!spaceRecoveryId,
                      },
                      { id: "members", title: t`Members`, image: "person.2" },
                      { id: "settings", title: t`Settings`, image: "gearshape" },
                      ...(item.spaceAboveId || item.spaceBelowId
                        ? [
                            {
                              id: "move-up",
                              title: t`Move space up`,
                              image: "arrow.up" as const,
                              disabled:
                                !item.spaceAboveId || !moveSpace || spaceBusy || !!spaceRecoveryId,
                            },
                            {
                              id: "move-down",
                              title: t`Move space down`,
                              image: "arrow.down" as const,
                              disabled:
                                !item.spaceBelowId || !moveSpace || spaceBusy || !!spaceRecoveryId,
                            },
                          ]
                        : []),
                      ...(canDeleteInboxSpace(item.space)
                        ? [
                            {
                              id: "delete",
                              title: t`Delete space`,
                              image: "trash" as const,
                              destructive: true,
                              disabled: spaceBusy || !!spaceRecoveryId,
                            },
                          ]
                        : []),
                    ],
                    label: t`Space actions for ${ph({ name: item.title })}`,
                    onAction: (id) => {
                      if (!item.space) return;
                      if (id === "new-bot") createBotInSpace(item.space.id);
                      else if (id === "move-up") {
                        if (item.spaceAboveId) moveSpace?.(item.space.id, item.spaceAboveId);
                      } else if (id === "move-down") {
                        if (item.spaceBelowId) moveSpace?.(item.space.id, item.spaceBelowId);
                      } else if (id === "delete") confirmDeleteSpace(item.space);
                      else
                        router.push({
                          pathname: id === "members" ? "/space-members" : "/space",
                          params: { spaceId: item.space.id, name: item.space.name },
                        });
                    },
                  }
            }
            appearance={appearance}
          />
        ) : (
          <SectionHeading
            title={item.title}
            count={item.collapsed ? (item.count ?? 0) : undefined}
            collapsed={item.collapsed === true}
            onPress={() => toggleCollapsed(item.key)}
            onRename={
              Platform.OS === "ios" && item.sectionId
                ? () => {
                    if (item.sectionId)
                      promptRenameSection({ id: item.sectionId, name: item.title }, spaceId);
                  }
                : undefined
            }
            onDelete={
              sharing || !item.sectionId
                ? undefined
                : () => {
                    if (item.sectionId) deleteSection({ id: item.sectionId, name: item.title });
                  }
            }
            appearance={appearance}
          />
        )
      ) : item.type === "group" ? (
        <GroupRow
          group={item.group}
          origin={item.origin}
          day={day}
          now={now}
          onPress={openGroup}
          onLongPress={!SWIPE_ROWS ? organizeGroup : undefined}
          onAction={SWIPE_ROWS ? groupAction : undefined}
          sections={sectionsOf(item.group.spaceId)}
          onOrganize={organizeFromMenu}
          onEditSection={editSectionFromMenu}
          onSnooze={snoozeChat}
          onReorder={!sharing ? onReorderBots : undefined}
        />
      ) : (
        <BotRow
          bot={item.bot}
          origin={item.origin}
          day={day}
          now={now}
          onPress={openBot}
          onLongPress={!sharing && !SWIPE_ROWS ? organizeBot : undefined}
          onAction={!sharing && SWIPE_ROWS ? botAction : undefined}
          sections={sectionsOf(item.bot.spaceId)}
          onOrganize={organizeFromMenu}
          onEditSection={editSectionFromMenu}
          onSnooze={snoozeChat}
          onReorder={!sharing ? onReorderBots : undefined}
        />
      );
    },
    [
      appearance,
      botAction,
      chooseInboxSpace,
      confirmDeleteSpace,
      createBotInSpace,
      deleteSection,
      promptRenameSection,
      day,
      now,
      editSectionFromMenu,
      groupAction,
      moveSpace,
      spaceId,
      openBot,
      openGroup,
      organizeBot,
      organizeFromMenu,
      organizeGroup,
      onReorderBots,
      router,
      sectionsOf,
      sharing,
      snoozeChat,
      spaces,
      spaceBusy,
      spaceRecoveryId,
      styles,
      t,
      toggleCollapsed,
    ],
  );
}
