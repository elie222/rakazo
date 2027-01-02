import { t } from "@lingui/core/macro";
import type { ImperativeRouter, NativeStackNavigationOptions } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { iosAtLeast } from "../../../lib/native/native-controls";
import type { BotProfileAction } from "../../bots/bot-actions-menu";
import { BotProfileMenu, botActionsMenuItem } from "../../bots/bot-actions-menu";
import { NativeSymbol } from "../../native/native-symbol";
import { trailingHeaderOptions } from "../../native/sheet-header";

/**
 * What a one-to-one chat's "…" menu leads with, ahead of the bot's own actions. The route's
 * first frame shows just these, so the button is there before the chat renders.
 */
export function chatMenuLead(
  router: ImperativeRouter,
  {
    botId,
    threadId,
    name,
    canInvite,
    onFind,
    onShowPins,
  }: {
    botId: string;
    threadId?: string;
    name: string;
    canInvite: boolean;
    onFind?: () => void;
    onShowPins?: () => void;
  },
): BotProfileAction[] {
  return [
    ...(canInvite
      ? [
          {
            id: "invite",
            text: t`Invite a friend`,
            icon: "gift" as const,
            onPress: () => router.push("/invite"),
          },
        ]
      : []),
    {
      id: "profile",
      text: t`View profile`,
      icon: "person.crop.circle",
      onPress: () => router.push({ pathname: "/bot-profile", params: { botId, name } }),
    },
    ...(onFind
      ? [{ id: "find", text: t`Find in chat`, icon: "magnifyingglass" as const, onPress: onFind }]
      : []),
    {
      id: "record-meeting",
      text: t`Record in-person meeting`,
      icon: "waveform",
      onPress: () =>
        router.push({ pathname: "/meetings", params: { botId, threadId, record: "1" } }),
    },
    ...(onShowPins
      ? [{ id: "pins", text: t`Pinned messages`, icon: "pin" as const, onPress: onShowPins }]
      : []),
  ];
}

/**
 * Chat actions keep their shape from the route's first frame through the live header. A
 * chat that can be written in gathers its actions, pinned messages among them, in one "…" menu.
 */
export function threadHeaderRight({
  inGroup,
  readOnly,
  color,
  onGroupSettings,
  onFind,
  onShowPins,
  menu: chatActions,
  pinnedPages,
  cart,
  restore,
}: {
  inGroup: boolean;
  readOnly: boolean;
  color: string;
  onGroupSettings: () => void;
  onFind?: () => void;
  onShowPins?: () => void;
  pinnedPages?: readonly BotProfileAction[];
  menu?: readonly BotProfileAction[];
  cart?: { count: number; onPress: () => void };
  restore?: { onPress: () => void; pending?: boolean };
}): NativeStackNavigationOptions {
  const groupMenu: readonly BotProfileAction[] | undefined =
    inGroup && !readOnly
      ? [
          ...(pinnedPages ?? []),
          ...(onFind
            ? [
                {
                  id: "find",
                  text: t`Find in chat`,
                  icon: "magnifyingglass" as const,
                  onPress: onFind,
                },
              ]
            : []),
          ...(onShowPins
            ? [{ id: "pins", text: t`Pinned messages`, icon: "pin" as const, onPress: onShowPins }]
            : []),
          {
            id: "settings",
            text: t`Group settings`,
            icon: "gearshape" as const,
            onPress: onGroupSettings,
          },
        ]
      : undefined;
  const menu: readonly BotProfileAction[] | undefined =
    groupMenu ??
    (pinnedPages?.length
      ? [
          ...pinnedPages,
          ...(chatActions ?? []),
          ...(!chatActions && onShowPins
            ? [{ id: "pins", text: t`Pinned messages`, icon: "pin" as const, onPress: onShowPins }]
            : []),
        ]
      : chatActions);
  const pinsAction =
    onShowPins && !menu
      ? ({
          title: t`Pinned messages`,
          ios: "pin",
          android: "pin-outline",
          onPress: onShowPins,
        } as const)
      : null;
  const cartAction = cart
    ? ({
        title: t`Cart (${cart.count})`,
        ios: "cart",
        android: "cart-outline",
        onPress: cart.onPress,
        badge: String(cart.count),
      } as const)
    : null;
  const actions = [pinsAction, cartAction].filter((action) => action !== null);
  const restoreOptions = restore
    ? trailingHeaderOptions(t`Restore`, restore.onPress, restore.pending)
    : undefined;
  const menuLabel = t`Chat actions`;
  if (!actions.length && !menu?.length) {
    return restoreOptions ?? { headerRight: undefined, unstable_headerRightItems: undefined };
  }
  return {
    unstable_headerRightItems: iosAtLeast(26)
      ? () => [
          ...(restoreOptions?.unstable_headerRightItems?.() ?? []),
          ...(menu?.length ? [botActionsMenuItem(menu, menuLabel)] : []),
          ...actions.map(
            (action) =>
              ({
                type: "button",
                label: action.title,
                accessibilityLabel: action.title,
                icon: { type: "sfSymbol", name: action.ios },
                onPress: action.onPress,
                ...("badge" in action ? { badge: { value: action.badge } } : {}),
              }) as const,
          ),
        ]
      : undefined,
    headerRight: () => (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
        {actions.toReversed().map((action) => (
          <Pressable
            key={action.ios}
            accessibilityRole="button"
            accessibilityLabel={action.title}
            hitSlop={8}
            onPress={action.onPress}
            style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
          >
            <NativeSymbol ios={action.ios} android={action.android} size={21} color={color} />
            {"badge" in action ? (
              <Text style={{ color, fontVariant: ["tabular-nums"] }}>{action.badge}</Text>
            ) : null}
          </Pressable>
        ))}
        {menu?.length ? <BotProfileMenu actions={menu} label={menuLabel} color={color} /> : null}
        {restoreOptions?.headerRight?.()}
      </View>
    ),
  };
}
