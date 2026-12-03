import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { OrganizationList } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { resolveMobileAppearance } from "../../lib/appearance/appearance";
import {
  activeOrganization,
  organizationActions,
  organizationForAction,
  organizationSwitchActions,
  otherOrganizationHasUnread,
  switchOrganization,
} from "../../lib/spaces/organizations";
import { InboxTitleMenu } from "./inbox-title-menu";

/** Switches to the organization row picked from a menu. */
export function useOrganizationMenuAction(list: OrganizationList | undefined) {
  const { t } = useLingui();
  return (action: string) => {
    const target = organizationForAction(list, action);
    if (!target || !list) return;
    void switchOrganization(target, list.organizations).then((switched) => {
      if (!switched) Alert.alert(t`Could not switch spaces`, t`Try again.`);
    });
  };
}

/** The inbox title once there is a second organization: the active one's name, opening a switcher. */
export function OrganizationTitleMenu({ list }: { list: OrganizationList | undefined }) {
  const { t } = useLingui();
  const onAction = useOrganizationMenuAction(list);
  const actions = organizationSwitchActions(list);
  const active = activeOrganization(list);
  if (actions.length === 0 || !active) return null;
  const unread = otherOrganizationHasUnread(list);
  const name = active.name;
  return (
    <InboxTitleMenu
      title={name}
      label={unread ? t`${name}, unread chats in another organization` : name}
      unread={unread}
      actions={actions}
      onAction={onAction}
      testID="organization-menu"
    />
  );
}

const NEW_ORGANIZATION = "new-organization";
const ORGANIZATION_SETTINGS = "organization-settings";

/**
 * Wraps the account's organization row: a menu that switches organization, starts a new one,
 * or opens the active one's settings.
 */
export function OrganizationRowMenu({
  list,
  onCreate,
  onSettings,
  children,
}: {
  list: OrganizationList;
  onCreate: () => void;
  onSettings: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const onSwitch = useOrganizationMenuAction(list);
  const active = activeOrganization(list);
  // Native menu hosts size to their contents, so measure outside the host.
  const [width, setWidth] = useState<number>();
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={rowMenuStyles.fullWidth}
    >
      <MenuView
        style={rowMenuStyles.fullWidth}
        actions={[
          {
            id: "organizations",
            title: "",
            displayInline: true,
            subactions: organizationActions(list),
          },
          { id: NEW_ORGANIZATION, title: t`New organization`, image: "plus" },
          { id: ORGANIZATION_SETTINGS, title: t`Organization settings`, image: "gearshape" },
        ]}
        colorScheme={resolveMobileAppearance()}
        onPressAction={({ nativeEvent }) => {
          const action = nativeEvent.event;
          if (action === NEW_ORGANIZATION) onCreate();
          else if (action === ORGANIZATION_SETTINGS) onSettings();
          else if (organizationForAction(list, action)?.id !== active?.id) onSwitch(action);
        }}
      >
        <View style={[rowMenuStyles.fullWidth, { width }]}>{children}</View>
      </MenuView>
    </View>
  );
}

const rowMenuStyles = StyleSheet.create({
  fullWidth: { alignSelf: "stretch" },
});
