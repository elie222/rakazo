import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useOrganizationModelDraft } from "@rakazo/chat-ui/organization-model";
import type { ModelApiProtocol, OrganizationModelConnectInput } from "@rakazo/contracts";
import {
  MAX_MODEL_CONNECTION_LABEL,
  MODEL_API_PROTOCOLS,
  ORGANIZATION_MODEL_API_KEY_MIN_LENGTH,
} from "@rakazo/contracts";
import { modelApiKeyAdvice, organizationProviderChoices } from "@rakazo/i18n/model-provider";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text } from "react-native";
import { HeaderRowsEditor } from "../../../components/integrations/header-rows-editor";
import { NativeSymbol } from "../../../components/native/native-symbol";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
} from "../../../components/settings/settings-group";
import { ErrorText } from "../../../components/ui/error-text";
import { LoadFailure } from "../../../components/ui/load-failure";
import { MenuPicker } from "../../../components/ui/menu-picker";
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
import { activeOrganization, useOrganizations } from "../../../lib/spaces/organizations";

type Change =
  | { kind: "remove"; id: string }
  | { kind: "create"; input: OrganizationModelConnectInput };

/** The organization's shared model keys, which its members can pick as a Space's main model. */
export default function OrganizationModelsScreen() {
  const { organizationId } = useLocalSearchParams<{ organizationId?: string }>();
  const organizations = useOrganizations();
  const organization = organizationId
    ? organizations.data?.organizations.find((entry) => entry.id === organizationId)
    : activeOrganization(organizations.data);
  const spaceId = organization?.defaultSpaceId;
  // Its reads and saves all go to the organization's default Space.
  if (spaceId) return <OrganizationModels key={spaceId} spaceId={spaceId} />;
  return (
    <Unavailable
      error={organizations.error}
      loading={!organizations.data}
      onRetry={() => void organizations.refetch()}
    />
  );
}

function Unavailable({
  error,
  loading,
  onRetry,
}: {
  error: Error | null;
  loading: boolean;
  onRetry: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {error ? (
        <LoadFailure message={errorText(error)} onRetry={onRetry} />
      ) : loading ? (
        <ActivityIndicator color={native.secondaryLabel} />
      ) : (
        <Text style={styles.error}>{t`Organization not found`}</Text>
      )}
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
  const catalog = useScreenQuery(rpcQuery("models/list", undefined, spaceId));
  const view = query.data;
  const [adding, setAdding] = useState(false);
  const { draft, compatible, input, shortKey, headerError, update, reset } =
    useOrganizationModelDraft();
  const { provider, apiProtocol, headerRows } = draft;
  const save = useSave({
    sensitive: true,
    target: { scope: "space", spaceId },
    save: async (change: Change, send) => {
      if (change.kind === "remove")
        await send("models/organizationConnections/remove", { id: change.id });
      else await send("models/organizationConnections/create", change.input);
    },
    stale: [read.queryKey, rpcQuery("me", undefined, spaceId).queryKey],
    onSaved: (_, change) => {
      if (change.kind !== "create") return;
      reset();
      setAdding(false);
    },
  });
  const providers = organizationProviderChoices(catalog.data ?? []);
  useScreenHeader({
    action: adding
      ? {
          label: t`Add`,
          disabled: !input,
          busy: save.pending,
          onPress: () => {
            if (input) save.run({ kind: "create", input });
          },
        }
      : null,
  });
  const fields = [
    ...(compatible ? [{ key: "baseUrl" as const, label: t`Base URL` }] : []),
    { key: "modelId" as const, label: t`Model ID` },
    { key: "label" as const, label: t`Name` },
    { key: "apiKey" as const, label: t`API key` },
  ];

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
      {(query.error && !query.isFetching) || (catalog.error && !catalog.isFetching) ? (
        <LoadFailure
          message={errorText(query.error ?? catalog.error)}
          onRetry={() => void Promise.all([query.refetch(), catalog.refetch()])}
        />
      ) : null}
      {!view && !query.error ? <ActivityIndicator color={native.secondaryLabel} /> : null}
      {view ? (
        <SettingsGroup accessibilityLabel={t`Models`}>
          {view.connections.map((connection) =>
            view.canManage ? (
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
            ) : (
              <SettingsRow key={connection.id} title={connection.label} />
            ),
          )}
          {adding || !view.canManage ? null : (
            <SettingsRow
              key="add"
              title={t`Add model`}
              tinted
              leading={<NativeSymbol ios="plus" android="add" color={tokens.link} />}
              disabled={save.pending || !catalog.data}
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
        <SettingsGroup accessibilityLabel={t`Add model`} footer={modelApiKeyAdvice()}>
          <MenuPicker
            key="provider"
            label={t`Provider`}
            placeholder={t`Choose a provider`}
            value={provider}
            choices={providers.map((entry) => ({ key: entry.id, label: entry.name }))}
            disabled={save.pending}
            onChange={(provider) => update({ provider })}
          />
          {compatible ? (
            <MenuPicker
              label={t`Protocol`}
              value={apiProtocol}
              choices={MODEL_API_PROTOCOLS.map(({ key, title }) => ({ key, label: title }))}
              disabled={save.pending}
              onChange={(value) => update({ apiProtocol: value as ModelApiProtocol })}
            />
          ) : null}
          {fields.map(({ key, label }) => (
            <SettingsInputRow
              key={key}
              accessibilityLabel={label}
              placeholder={label}
              value={draft[key]}
              maxLength={
                key === "label" ? MAX_MODEL_CONNECTION_LABEL : key === "modelId" ? 512 : undefined
              }
              secureTextEntry={key === "apiKey"}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!save.pending}
              onChangeText={(value) => update({ [key]: value })}
            />
          ))}
        </SettingsGroup>
      ) : null}
      {shortKey ? (
        <ErrorText style={styles.error}>
          {t`API keys must contain at least ${ORGANIZATION_MODEL_API_KEY_MIN_LENGTH} characters.`}
        </ErrorText>
      ) : null}
      {adding && compatible ? (
        <HeaderRowsEditor
          rows={headerRows}
          onChange={(headerRows) => update({ headerRows })}
          disabled={save.pending}
        />
      ) : null}
      {headerError ? (
        <ErrorText style={styles.error}>
          {t`Check for duplicate or reserved header names and invalid characters.`}
        </ErrorText>
      ) : null}
      {save.error ? (
        <ErrorText style={styles.error}>
          {errorText(save.error, t`Could not save organization model`)}
        </ErrorText>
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
