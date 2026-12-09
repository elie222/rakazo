import { useLingui } from "@lingui/react/macro";
import type { WorkspaceAppDescriptor, WorkspaceAppId } from "@rakazo/contracts";
import type { Href } from "expo-router";
import { useNavigation, useRouter } from "expo-router";
import type { ReactNode } from "react";
import { useLayoutEffect } from "react";
import { useUiLocale } from "../i18n/i18n";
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
  activityMode,
  toggleActivityMode,
  runCreateAction,
  headerTitle,
  workspaceApps = [],
}: {
  nativeHeader: boolean;
  ready: boolean;
  hasSession: boolean;
  activityMode: boolean;
  toggleActivityMode: () => void;
  runCreateAction: (action: CreateAction) => void;
  headerTitle?: () => ReactNode;
  workspaceApps?: readonly WorkspaceAppDescriptor[];
}) {
  const navigation = useNavigation();
  const router = useRouter();
  const { t, i18n } = useLingui();
  const locale = useUiLocale();
  useLayoutEffect(() => {
    if (!nativeHeader) return;
    const signedIn = ready && hasSession;
    const appMeta: Record<
      WorkspaceAppId,
      { label: string; sfSymbol: "envelope" | "calendar" | "rectangle.split.3x1" | "tablecells" }
    > = {
      mail: { label: t`Mail`, sfSymbol: "envelope" },
      calendar: { label: t`Calendar`, sfSymbol: "calendar" },
      board: { label: t`Board`, sfSymbol: "rectangle.split.3x1" },
      collections: { label: t`Collections`, sfSymbol: "tablecells" },
    };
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
                  const meta = appMeta[app.id as WorkspaceAppId];
                  return {
                    type: "action" as const,
                    label: meta.label,
                    icon: { type: "sfSymbol" as const, name: meta.sfSymbol },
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
      title: "",
      headerTitle,
      unstable_headerRightItems: () => [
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
    activityMode,
    toggleActivityMode,
    runCreateAction,
    headerTitle,
    workspaceApps,
    router,
    t,
    locale,
  ]);
}
