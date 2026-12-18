import { t } from "@lingui/core/macro";
import type { ImperativeRouter, NativeStackNavigationOptions } from "expo-router";
import { Pressable, View } from "react-native";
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
    onShowPins,
  }: {
    botId: string;
    threadId?: string;
    name: string;
    canInvite: boolean;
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
 * one-to-one chat gathers its actions, pinned messages among them, in one "…" menu.
 */
export function threadHeaderRight({
  inGroup,
  readOnly,
  color,
  onGroupSettings,
  onShowPins,
  menu,
  restore,
}: {
  inGroup: boolean;
  readOnly: boolean;
  color: string;
  onGroupSettings: () => void;
  onShowPins?: () => void;
  menu?: readonly BotProfileAction[];
  restore?: { onPress: () => void; pending?: boolean };
}): NativeStackNavigationOptions {
  const groupAction =
    inGroup && !readOnly
      ? ({
          title: t`Group settings`,
          ios: "gearshape",
          android: "settings-outline",
          onPress: onGroupSettings,
        } as const)
      : null;
  const pinsAction =
    onShowPins && !menu
      ? ({
          title: t`Pinned messages`,
          ios: "pin",
          android: "pin-outline",
          onPress: onShowPins,
        } as const)
      : null;
  const actions = [groupAction, pinsAction].filter((action) => action !== null);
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
            ({ title, ios, onPress }) =>
              ({
                type: "button",
                label: title,
                accessibilityLabel: title,
                icon: { type: "sfSymbol", name: ios },
                onPress,
              }) as const,
          ),
        ]
      : undefined,
    headerRight: () => (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
        {actions.toReversed().map(({ title, ios, android, onPress }) => (
          <Pressable
            key={ios}
            accessibilityRole="button"
            accessibilityLabel={title}
            hitSlop={8}
            onPress={onPress}
          >
            <NativeSymbol ios={ios} android={android} size={21} color={color} />
          </Pressable>
        ))}
        {menu?.length ? <BotProfileMenu actions={menu} label={menuLabel} color={color} /> : null}
        {restoreOptions?.headerRight?.()}
      </View>
    ),
  };
}
