import { useLingui } from "@lingui/react/macro";
import type { OrganizationList } from "@rakazo/contracts";
import type { inboxView } from "@rakazo/core";
import type { ReactNode } from "react";
import { Alert, Text, View } from "react-native";
import { useThemedStyles } from "../../lib/native/native";
import {
  activeOrganization,
  organizationActions,
  organizationForAction,
  switchOrganization,
} from "../../lib/spaces/organizations";
import { Chevron } from "../ui/row-accessories";
import { RowMenu } from "../ui/row-menu";
import { createInboxStyles } from "./inbox-styles";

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
  return (
    <RowMenu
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
      onAction={(action) => {
        if (action === NEW_ORGANIZATION) onCreate();
        else if (action === ORGANIZATION_SETTINGS) onSettings();
        else if (organizationForAction(list, action)?.id !== active?.id) onSwitch(action);
      }}
    >
      {children}
    </RowMenu>
  );
}

export function InboxOrganizationFilter({
  inbox,
  setFilter,
}: {
  inbox: ReturnType<typeof inboxView>;
  setFilter: (id: string | null) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createInboxStyles);
  const current = inbox.selected?.label ?? t`All organizations`;
  return (
    <RowMenu
      actions={[{ value: "", label: t`All organizations` }, ...inbox.options].map(
        ({ value, label }) => ({
          id: value || "all",
          title: label,
          state: (inbox.selected?.value ?? "") === value ? "on" : "off",
        }),
      )}
      onAction={(id) => setFilter(id === "all" ? null : id)}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={t`Filter by organization`}
        accessibilityValue={{ text: current }}
        style={styles.recoveryAction}
      >
        <View style={styles.spaceTitleRow}>
          <Text numberOfLines={1} style={styles.spaceTitle}>
            {current}
          </Text>
          <Chevron expanded />
        </View>
      </View>
    </RowMenu>
  );
}
