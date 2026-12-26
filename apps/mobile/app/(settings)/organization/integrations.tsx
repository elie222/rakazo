import { useLingui } from "@lingui/react/macro";
import { canManageOrganizationMembers, organizationInventoryAvailable } from "@rakazo/core";
import {
  integrationSummary,
  inventoryNote,
  inventoryUnavailable,
} from "@rakazo/i18n/integration-summary";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { ActivityIndicator, ScrollView, StyleSheet } from "react-native";
import { SettingsGroup, SettingsRow } from "../../../components/settings/settings-group";
import { LoadFailure } from "../../../components/ui/load-failure";
import { useLiveStream } from "../../../lib/api/roster-signals";
import { errorText } from "../../../lib/api/user-error";
import { useSideInsets } from "../../../lib/layout/side-insets";
import { rpcQuery } from "../../../lib/query/query";
import { useScreenQuery } from "../../../lib/query/screen-query";
import { activeOrganization, useOrganizations } from "../../../lib/spaces/organizations";

export default function OrganizationIntegrations() {
  useLiveStream(useIsFocused());
  const { t } = useLingui();
  const sideInsets = useSideInsets();
  const { organizationId } = useLocalSearchParams<{ organizationId?: string }>();
  const organizations = useOrganizations();
  const organization = organizationId
    ? organizations.data?.organizations.find((item) => item.id === organizationId)
    : activeOrganization(organizations.data);
  const allowed = !!organization && canManageOrganizationMembers(organization);
  const available = allowed && organizationInventoryAvailable(organization);
  const inventory = useScreenQuery(
    {
      ...rpcQuery("organizations/integrations", undefined, organization?.defaultSpaceId),
      gcTime: 0,
    },
    { enabled: available },
  );
  return (
    <ScrollView
      style={sideInsets}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
    >
      {organizations.isError ? (
        <LoadFailure
          message={errorText(organizations.error)}
          onRetry={() => void organizations.refetch()}
        />
      ) : organizations.isPending ? (
        <ActivityIndicator />
      ) : !available ? (
        <SettingsGroup>
          <SettingsRow
            title={
              allowed ? inventoryUnavailable() : t`Only owners and admins can view integrations.`
            }
          />
        </SettingsGroup>
      ) : inventory.isError ? (
        <LoadFailure
          message={errorText(inventory.error)}
          onRetry={() => void inventory.refetch()}
        />
      ) : inventory.isPending ? (
        <ActivityIndicator />
      ) : (
        <SettingsGroup footer={inventoryNote()}>
          {inventory.data.length ? (
            inventory.data.map((row) => (
              <SettingsRow key={row.name ?? row.kind} {...integrationSummary(row)} />
            ))
          ) : (
            <SettingsRow title={t`No integrations recorded`} />
          )}
        </SettingsGroup>
      )}
    </ScrollView>
  );
}
const styles = StyleSheet.create({ content: { padding: 20, paddingBottom: 40 } });
