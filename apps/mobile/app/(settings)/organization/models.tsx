import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { OrganizationModelConnectInput } from "@rakazo/contracts";
import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  OrganizationModelConnectInputSchema,
  organizationModelProviders,
  providerDisplayName,
} from "@rakazo/contracts";
import { popularModelProvidersFirst } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text } from "react-native";
import { NativeSymbol } from "../../../components/native/native-symbol";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
} from "../../../components/settings/settings-group";
import { LoadFailure } from "../../../components/ui/load-failure";
import { MenuPickerMenu } from "../../../components/ui/menu-picker";
import { errorText } from "../../../lib/api/user-error";
import { mobileTokens } from "../../../lib/appearance/appearance";
import { useSideInsets } from "../../../lib/layout/side-insets";
import {
  native,
  useMobileTokens,
  useResolvedAppearance,
  useThemedStyles,
} from "../../../lib/native/native";
import { useScreenHeader } from "../../../lib/navigation/screen-header";
import { rpcQuery, useSave } from "../../../lib/query/query";
import { useScreenQuery } from "../../../lib/query/screen-query";
import { useOrganizations } from "../../../lib/spaces/organizations";

type Draft = { label: string; modelId: string; apiKey: string; baseUrl: string };
const emptyDraft: Draft = { label: "", modelId: "", apiKey: "", baseUrl: "" };

type Change =
  | { kind: "remove"; id: string }
  | { kind: "create"; input: OrganizationModelConnectInput };

/** The organization's shared model keys, which its members can pick as a Space's main model. */
export default function OrganizationModelsScreen() {
  const { organizationId } = useLocalSearchParams<{ organizationId: string }>();
  const organization = useOrganizations().data?.organizations.find(
    (entry) => entry.id === organizationId,
  );
  const spaceId = organization?.defaultSpaceId;
  // Its reads and saves all go to the organization's default Space.
  return spaceId ? <OrganizationModels key={spaceId} spaceId={spaceId} /> : <Loading />;
}

function Loading() {
  const styles = useThemedStyles(createStyles);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <ActivityIndicator color={native.secondaryLabel} />
    </ScrollView>
  );
}

function OrganizationModels({ spaceId }: { spaceId: string }) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const tokens = useMobileTokens();
  const appearance = useResolvedAppearance();
  const sideInsets = useSideInsets();
  const read = rpcQuery("models/organizationConnections/available", undefined, spaceId);
  const query = useScreenQuery(read);
  const catalog = useScreenQuery(rpcQuery("models/list", undefined, spaceId)).data;
  const view = query.data;
  const [adding, setAdding] = useState(false);
  const [provider, setProvider] = useState("");
  const [draft, setDraft] = useState(emptyDraft);
  const save = useSave({
    target: { scope: "space", spaceId },
    save: async (change: Change, send) => {
      if (change.kind === "remove")
        await send("models/organizationConnections/remove", { id: change.id });
      else await send("models/organizationConnections/create", change.input);
    },
    stale: [read.queryKey, rpcQuery("me", undefined, spaceId).queryKey],
    onSaved: (_, change) => {
      if (change.kind !== "create") return;
      setDraft(emptyDraft);
      setProvider("");
      setAdding(false);
    },
  });
  const providers = organizationModelProviders(
    popularModelProvidersFirst(
      [...new Map((catalog ?? []).map((entry) => [entry.provider, entry])).values()].map(
        (entry) => ({ id: entry.provider, name: providerDisplayName(localizeModelEntry(entry)) }),
      ),
      (entry) => entry.id,
      (entry) => entry.name,
    ),
  );
  const compatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const input = { ...draft, provider, baseUrl: compatible ? draft.baseUrl : undefined };
  const valid = Boolean(provider) && OrganizationModelConnectInputSchema.safeParse(input).success;
  useScreenHeader({
    action: adding
      ? {
          label: t`Add`,
          disabled: !valid,
          busy: save.pending,
          onPress: () => save.run({ kind: "create", input }),
        }
      : null,
  });
  const fields = [
    ...(compatible ? [{ key: "baseUrl" as const, label: t`Base URL` }] : []),
    { key: "modelId" as const, label: t`Model ID` },
    { key: "label" as const, label: t`Name` },
    { key: "apiKey" as const, label: t`API key` },
  ];
  const providerName = providers.find((entry) => entry.id === provider)?.name;

  function confirmRemove(connection: { id: string; label: string }) {
    Alert.alert(
      t`Remove ${ph({ label: connection.label })} for everyone in the organization?`,
      undefined,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Remove`,
          style: "destructive",
          onPress: () => save.run({ kind: "remove", id: connection.id }),
        },
      ],
    );
  }

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
    >
      {query.error && !query.isFetching ? (
        <LoadFailure message={errorText(query.error)} onRetry={() => void query.refetch()} />
      ) : null}
      {!view && !query.error ? <ActivityIndicator color={native.secondaryLabel} /> : null}
      {view ? (
        <SettingsGroup accessibilityLabel={t`Models`}>
          {view.connections.map((connection) => (
            <MenuView
              key={connection.id}
              shouldOpenOnLongPress
              colorScheme={appearance}
              actions={[
                {
                  id: "remove",
                  title: t`Remove`,
                  image: "trash",
                  attributes: { destructive: true, disabled: save.pending },
                },
              ]}
              onPressAction={() => confirmRemove(connection)}
            >
              <SettingsRow
                title={connection.label}
                accessibilityActions={[{ name: "remove", label: t`Remove` }]}
                onAccessibilityAction={() => confirmRemove(connection)}
              />
            </MenuView>
          ))}
          {adding ? null : (
            <SettingsRow
              key="add"
              title={t`Add model`}
              tinted
              leading={<NativeSymbol ios="plus" android="add" color={tokens.link} />}
              disabled={save.pending}
              accessibilityRole="button"
              onPress={() => {
                save.reset();
                setAdding(true);
              }}
            />
          )}
        </SettingsGroup>
      ) : null}
      {adding ? (
        <SettingsGroup accessibilityLabel={t`Add model`}>
          <MenuPickerMenu
            key="provider"
            label={t`Provider`}
            value={provider}
            choices={providers.map((entry) => ({ key: entry.id, label: entry.name }))}
            disabled={save.pending}
            onChange={setProvider}
          >
            <SettingsRow
              title={t`Provider`}
              value={providerName ?? t`Choose a provider`}
              chevron="down"
              accessibilityRole="button"
            />
          </MenuPickerMenu>
          {fields.map(({ key, label }) => (
            <SettingsInputRow
              key={key}
              accessibilityLabel={label}
              placeholder={label}
              value={draft[key]}
              secureTextEntry={key === "apiKey"}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!save.pending}
              onChangeText={(value) => setDraft({ ...draft, [key]: value })}
            />
          ))}
        </SettingsGroup>
      ) : null}
      {save.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {errorText(save.error, t`Could not save organization model`)}
        </Text>
      ) : null}
    </ScrollView>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { width: "100%", padding: 20, gap: 24, paddingBottom: 40 },
    error: { color: tokens.destructive, fontSize: 14 },
  });
}
