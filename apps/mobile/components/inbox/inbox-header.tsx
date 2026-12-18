import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { WorkspaceAppDescriptor, WorkspaceAppId } from "@rakazo/contracts";
import type { Href } from "expo-router";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import type { CreateAction } from "../../lib/inbox/create-chooser";
import { createMenuActions, isCreateAction } from "../../lib/inbox/create-chooser";
import { setInboxHidden, useSplitView } from "../../lib/layout/split-view";
import { useThemedStyles } from "../../lib/native/native";
import { WORKSPACE_APP_META } from "../../lib/navigation/workspace-apps";
import { GlassSurface } from "../native/glass-surface";
import { NativeSymbol } from "../native/native-symbol";
import {
  CREATE_MENU_GAP,
  createInboxStyles,
  inboxHeaderPaddingTop,
  inboxHeaderTotalHeight,
} from "./inbox-styles";

/** Total height of the floating inbox header from the top edge of the screen. */
export function inboxHeaderHeight(insetsTop: number, embedded: boolean) {
  return inboxHeaderTotalHeight(insetsTop, embedded, Platform.OS === "ios");
}

/**
 * The inbox's own header where it has no native bar: beside a chat in split view, and before
 * iOS 26. Its controls float over the list on Liquid Glass wherever that exists.
 */
export function InboxHeader({
  initials,
  reordering = false,
  onDoneReordering,
  activityMode,
  toggleActivityMode,
  runCreateAction,
  columnInsets,
  embedded = false,
  workspaceApps = [],
}: {
  initials: string;
  reordering?: boolean;
  onDoneReordering?: () => void;
  activityMode: boolean;
  toggleActivityMode: () => void;
  runCreateAction: (action: CreateAction) => void;
  columnInsets: { left: number; right: number };
  embedded?: boolean;
  workspaceApps?: readonly WorkspaceAppDescriptor[];
}) {
  const tokens = mobileTokens();
  const appearance = resolveMobileAppearance();
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { foldActive } = useSplitView();
  if (reordering) {
    return (
      <View
        pointerEvents="box-none"
        style={[
          styles.header,
          {
            paddingTop: inboxHeaderPaddingTop(insets.top, embedded, Platform.OS === "ios"),
            paddingLeft: 16 + columnInsets.left,
            paddingRight: 16 + columnInsets.right,
          },
        ]}
      >
        <View />
        <GlassSurface style={styles.headerDonePill} fallbackStyle={styles.headerFill}>
          <Pressable
            testID="home-reorder-done-button"
            accessibilityRole="button"
            accessibilityLabel={t`Done`}
            onPress={onDoneReordering}
            hitSlop={4}
            style={({ pressed }) => [styles.headerDoneButton, pressed && styles.headerButtonActive]}
          >
            <Text style={styles.headerDoneLabel}>{t`Done`}</Text>
          </Pressable>
        </GlassSurface>
      </View>
    );
  }
  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.header,
        {
          paddingTop: inboxHeaderPaddingTop(insets.top, embedded, Platform.OS === "ios"),
          paddingLeft: 16 + columnInsets.left,
          paddingRight: 16 + columnInsets.right,
        },
      ]}
    >
      {/* Beside a chat Settings sits at the foot of the list, and this corner hides the list
          unless a fold keeps it in place. */}
      {embedded ? (
        foldActive ? null : (
          <GlassSurface
            shape="circle"
            style={styles.headerCircle}
            fallbackStyle={styles.headerFill}
          >
            <HeaderButton accessibilityLabel={t`Hide chats`} onPress={() => setInboxHidden(true)}>
              <NativeSymbol ios="sidebar.left" android="expand-outline" size={21} />
            </HeaderButton>
          </GlassSurface>
        )
      ) : (
        <GlassSurface shape="circle" style={styles.headerCircle} fallbackStyle={styles.headerFill}>
          <HeaderButton accessibilityLabel={t`Account`} onPress={() => router.push("/account")}>
            <Text style={styles.profileInitials}>{initials}</Text>
          </HeaderButton>
        </GlassSurface>
      )}
      <View pointerEvents="box-none" style={styles.headerActions}>
        {workspaceApps.length > 0 ? (
          <GlassSurface
            shape="circle"
            style={styles.headerCircle}
            fallbackStyle={styles.headerFill}
          >
            <MenuView
              actions={workspaceApps.map((app) => {
                const meta = WORKSPACE_APP_META[app.id as WorkspaceAppId];
                return {
                  id: app.id,
                  title: meta.label(),
                  ...(Platform.OS === "ios" ? { image: meta.ios } : {}),
                };
              })}
              {...(Platform.OS === "android" ? { style: { marginBottom: -CREATE_MENU_GAP } } : {})}
              colorScheme={appearance}
              onPressAction={({ nativeEvent }) => {
                const target = workspaceApps.find((app) => app.id === nativeEvent.event);
                if (target) router.push(target.mobilePath as Href);
              }}
            >
              <View
                accessibilityLabel={t`Apps`}
                accessibilityRole="button"
                style={[styles.headerButton, Platform.OS === "android" && styles.createMenuAnchor]}
              >
                <NativeSymbol ios="square.grid.2x2" android="grid-outline" size={19} />
              </View>
            </MenuView>
          </GlassSurface>
        ) : null}
        <GlassSurface style={styles.headerGroup} fallbackStyle={styles.headerFill}>
          <HeaderButton
            accessibilityLabel={t`Activity`}
            active={activityMode}
            accent
            onPress={toggleActivityMode}
          >
            <NativeSymbol
              ios={activityMode ? "bell.fill" : "bell"}
              android={activityMode ? "notifications" : "notifications-outline"}
              size={19}
              color={activityMode ? tokens.primaryForeground : tokens.foreground}
            />
          </HeaderButton>
          <HeaderButton
            testID="home-search-button"
            accessibilityLabel={t`Search`}
            onPress={() => router.push("/search")}
          >
            <NativeSymbol ios="magnifyingglass" android="search" size={19} />
          </HeaderButton>
        </GlassSurface>
        <GlassSurface shape="circle" style={styles.headerCircle} fallbackStyle={styles.headerFill}>
          <MenuView
            actions={createMenuActions(Platform.OS)}
            {...(Platform.OS === "android" ? { style: { marginBottom: -CREATE_MENU_GAP } } : {})}
            colorScheme={appearance}
            onPressAction={({ nativeEvent }) => {
              if (isCreateAction(nativeEvent.event)) runCreateAction(nativeEvent.event);
            }}
          >
            <View
              accessibilityLabel={t`Create`}
              accessibilityRole="button"
              style={[styles.headerButton, Platform.OS === "android" && styles.createMenuAnchor]}
            >
              <NativeSymbol ios="plus" android="add" size={20} />
            </View>
          </MenuView>
        </GlassSurface>
      </View>
    </View>
  );
}

function HeaderButton({
  testID,
  children,
  onPress,
  accessibilityLabel,
  active = false,
  accent = false,
}: {
  children: ReactNode;
  onPress: () => void;
  accessibilityLabel: string;
  testID?: string;
  active?: boolean;
  accent?: boolean;
}) {
  const styles = useThemedStyles(createInboxStyles);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        styles.headerButton,
        accent && active
          ? styles.headerButtonAccent
          : (active || pressed) && styles.headerButtonActive,
      ]}
    >
      {children}
    </Pressable>
  );
}
