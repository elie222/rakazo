import { useLingui } from "@lingui/react/macro";
import type { WorkspaceAppDescriptor, WorkspaceAppId } from "@rakazo/contracts";
import type { Href } from "expo-router";
import { useNavigation, useRouter } from "expo-router";
import { useLayoutEffect } from "react";
import { mobileTokens } from "../appearance/appearance";
import { useUiLocale } from "../i18n/i18n";
import { WORKSPACE_APP_META } from "../navigation/workspace-apps";
import type { CreateAction } from "./create-chooser";
import { createMenuItems } from "./create-chooser";

/**
 * Liquid Glass home header: activity and search together on the right, and create on its own
 * glass after them. Account and integrations sit in the bottom toolbar (`InboxToolbar`).
 */
export function useInboxHeader({
  nativeHeader,
  ready,
  hasSession,
  reordering = false,
  onDoneReordering,
  activityMode,
  toggleActivityMode,
  runCreateAction,
  workspaceApps = [],
}: {
  nativeHeader: boolean;
  ready: boolean;
  hasSession: boolean;
  reordering?: boolean;
  onDoneReordering?: () => void;
  activityMode: boolean;
  toggleActivityMode: () => void;
  runCreateAction: (action: CreateAction) => void;
  workspaceApps?: readonly WorkspaceAppDescriptor[];
}) {
  const navigation = useNavigation();
  const router = useRouter();
  const { t, i18n } = useLingui();
  const locale = useUiLocale();
  useLayoutEffect(() => {
    if (!nativeHeader) return;
    const signedIn = ready && hasSession;
    const appsMenu =
      workspaceApps.length > 0
        ? [
            {
              type: "menu" as const,
              label: t`Apps`,
              accessibilityLabel: t`Apps`,
              icon: { type: "sfSymbol" as const, name: "square.grid.2x2" as const },
              menu: {
                items: workspaceApps.map((app) => {
                  const meta = WORKSPACE_APP_META[app.id as WorkspaceAppId];
                  return {
                    type: "action" as const,
                    label: meta.label(),
                    icon: { type: "sfSymbol" as const, name: meta.ios },
                    onPress: () => router.push(app.mobilePath as Href),
                  };
                }),
              },
            },
          ]
        : [];
    navigation.setOptions({
      headerShown: signedIn,
      headerTransparent: true,
      headerStyle: { backgroundColor: "transparent" },
      title: reordering ? t`Reorder` : "",
      unstable_headerRightItems: () =>
        reordering
          ? [
              {
                type: "button" as const,
                label: t`Done`,
                accessibilityLabel: t`Done`,
                identifier: "home-reorder-done-button",
                variant: "prominent" as const,
                tintColor: mobileTokens().primary,
                onPress: () => onDoneReordering?.(),
              },
            ]
          : [
              ...appsMenu,
              {
                type: "button" as const,
                label: t`Activity`,
                accessibilityLabel: t`Activity`,
                icon: { type: "sfSymbol" as const, name: activityMode ? "bell.fill" : "bell" },
                selected: activityMode,
                onPress: toggleActivityMode,
              },
              {
                type: "button" as const,
                label: t`Search`,
                accessibilityLabel: t`Search`,
                identifier: "home-search-button",
                icon: { type: "sfSymbol" as const, name: "magnifyingglass" },
                onPress: () => router.push("/search"),
              },
              {
                type: "menu" as const,
                label: t`Create`,
                accessibilityLabel: t`Create`,
                icon: { type: "sfSymbol" as const, name: "plus" },
                // Creating is a different kind of action from the ways of looking at chats beside it.
                sharesBackground: false,
                menu: {
                  items: createMenuItems.map(({ id, label, sfSymbol }) => ({
                    type: "action" as const,
                    label: i18n._(label),
                    icon: { type: "sfSymbol" as const, name: sfSymbol },
                    onPress: () => runCreateAction(id),
                  })),
                },
              },
            ],
    });
  }, [
    nativeHeader,
    navigation,
    ready,
    hasSession,
    reordering,
    onDoneReordering,
    activityMode,
    toggleActivityMode,
    runCreateAction,
    workspaceApps,
    router,
    t,
    locale,
  ]);
}
