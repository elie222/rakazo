import { ph, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { McpOAuthClientSummary } from "@rakazo/contracts";
import { mcpSavedOAuthClientUpdate } from "@rakazo/core";
import { useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text } from "react-native";
import { NativeActionButton } from "../../components/native/native-action-button";
import {
  SettingsFooter,
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useSideInsets } from "../../lib/layout/side-insets";
import { announceToScreenReader } from "../../lib/native/announce";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { formRead, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

type EditDraft = {
  id: string;
  name: string;
  clientSecret: string;
  clearSecret: boolean;
  hasSecret: boolean;
  serverCount: number;
};

/** Manage personal saved OAuth clients reused across MCP servers. */
export default function McpOAuthClientsScreen() {
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const clientsRead = formRead(rpcQuery("mcp/oauthClients/list"));
  const serversRead = formRead(rpcQuery("mcp/servers/list"));
  const clientsQuery = useScreenQuery(clientsRead);
  const clients = Array.isArray(clientsQuery.data) ? clientsQuery.data : [];
  const [editing, setEditing] = useState<EditDraft | null>(null);

  const saveFailure = (failure: Error) => errorText(failure, t`Could not update OAuth client`);
  const update = useSave({
    save: async (draft: EditDraft, send) => {
      await send("mcp/oauthClients/update", mcpSavedOAuthClientUpdate(draft));
    },
    stale: [clientsRead.queryKey, serversRead.queryKey],
    onSaved: () => setEditing(null),
    onFailed: (failure) => announceToScreenReader(saveFailure(failure)),
  });

  const remove = useSave({
    save: (id: string, send) => send("mcp/oauthClients/remove", { id }),
    stale: [clientsRead.queryKey, serversRead.queryKey],
    onSaved: () => setEditing(null),
  });

  const busy = update.pending || remove.pending;
  const current = editing ? clients.find((item) => item.id === editing.id) : null;
  const changed = Boolean(
    editing &&
      current &&
      (editing.name.trim() !== current.name ||
        Boolean(editing.clientSecret) ||
        editing.clearSecret),
  );

  useScreenHeader({
    title: editing ? editing.name.trim() || t`OAuth client` : t`Saved OAuth clients`,
    action: editing
      ? {
          label: t`Save`,
          disabled: !editing.name.trim() || !changed,
          busy,
          onPress: () => update.run(editing),
        }
      : null,
  });

  function openEdit(client: McpOAuthClientSummary) {
    update.reset();
    remove.reset();
    setEditing({
      id: client.id,
      name: client.name,
      clientSecret: "",
      clearSecret: false,
      hasSecret: client.hasSecret,
      serverCount: client.serverCount,
    });
  }

  function confirmDelete(target: { id: string; name: string; serverCount: number }) {
    Alert.alert(t`Delete ${ph({ name: target.name })}?`, signOutWarning(target.serverCount), [
      { text: t`Cancel`, style: "cancel" },
      { text: t`Delete`, style: "destructive", onPress: () => remove.run(target.id) },
    ]);
  }

  const error = update.error
    ? saveFailure(update.error)
    : remove.error
      ? errorText(remove.error, t`Could not delete OAuth client`)
      : clientsQuery.error
        ? errorText(clientsQuery.error, t`Could not load OAuth clients`)
        : null;

  const secretWarning =
    editing && (editing.clientSecret || editing.clearSecret)
      ? signOutWarning(editing.serverCount)
      : undefined;

  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      {clientsQuery.isFetching && clients.length === 0 ? (
        <ActivityIndicator color={native.secondaryLabel} accessibilityLabel={t`Loading…`} />
      ) : null}
      {editing ? (
        <>
          <SettingsGroup label={t`OAuth client`}>
            <SettingsInputRow
              key="name"
              accessibilityLabel={t`Credential name`}
              placeholder={t`Credential name`}
              editable={!busy}
              maxLength={120}
              value={editing.name}
              onChangeText={(name) => setEditing({ ...editing, name })}
            />
            <SettingsInputRow
              key="secret"
              accessibilityLabel={t`New OAuth client secret (optional)`}
              placeholder={
                editing.hasSecret
                  ? t`New OAuth client secret (optional)`
                  : t`Client secret (optional)`
              }
              editable={!busy && !editing.clearSecret}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              value={editing.clientSecret}
              onChangeText={(clientSecret) => setEditing({ ...editing, clientSecret })}
            />
            {editing.hasSecret ? (
              <SettingsSwitch
                key="clear-secret"
                label={t`Remove saved secret`}
                disabled={busy}
                value={editing.clearSecret}
                onChange={(clearSecret) =>
                  setEditing({
                    ...editing,
                    clearSecret,
                    ...(clearSecret ? { clientSecret: "" } : {}),
                  })
                }
              />
            ) : null}
          </SettingsGroup>
          {secretWarning ? <SettingsFooter>{secretWarning}</SettingsFooter> : null}
          <NativeActionButton
            disabled={busy}
            fill={false}
            label={t`Cancel`}
            onPress={() => setEditing(null)}
            prominence="secondary"
          />
          <NativeActionButton
            disabled={busy}
            fill={false}
            label={t`Delete`}
            onPress={() => confirmDelete(editing)}
            prominence="destructive"
          />
        </>
      ) : clients.length > 0 ? (
        <SettingsGroup>
          {clients.map((client) => (
            <SettingsRow
              key={client.id}
              title={client.name}
              detail={client.authorizationServer ?? undefined}
              value={plural(client.serverCount, { one: "# server", other: "# servers" })}
              chevron="right"
              onPress={() => openEdit(client)}
            />
          ))}
        </SettingsGroup>
      ) : !clientsQuery.isFetching ? (
        <SettingsFooter>{t`No saved OAuth clients.`}</SettingsFooter>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </ScrollView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { padding: 16, gap: 20 },
    error: { color: mobileTokens().destructive, fontSize: 13 },
  });
}

/** What changing or deleting a saved client does to the servers that sign in with it. */
function signOutWarning(serverCount: number): string | undefined {
  return serverCount > 0
    ? plural(serverCount, {
        one: "Used by # server. Its OAuth sign-in will be cleared.",
        other: "Used by # servers. Their OAuth sign-ins will be cleared.",
      })
    : undefined;
}
