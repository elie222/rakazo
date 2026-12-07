import { useLingui } from "@lingui/react/macro";
import { mcpSavedOAuthClientValid, mcpServerAccountInput } from "@rakazo/core";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView, StyleSheet, Text } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useSideInsets } from "../../lib/layout/side-insets";
import { announceToScreenReader } from "../../lib/native/announce";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { formRead, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsInputRow } from "../settings/settings-group";
import { McpHeaderGroup } from "./mcp-header-group";
import { liveSavedClientRef, McpOAuthClientGroup } from "./mcp-oauth-client-group";

const emptyDraft = {
  name: "",
  headerName: "",
  headerValue: "",
  oauthClientRefId: null as string | null,
  oauthClientId: "",
  oauthClientSecret: "",
  oauthScope: "",
  oauthParams: "",
  saveOAuthClient: false,
  oauthClientName: "",
};
type Draft = typeof emptyDraft;

/** Adds another account to a remote MCP server: its name, its own header and the OAuth client it
 * signs in with. */
export function McpServerAccountScreen({ id }: { id: string }) {
  const router = useRouter();
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const serversRead = formRead(rpcQuery("mcp/servers/list"));
  const oauthClientsRead = formRead(rpcQuery("mcp/oauthClients/list"));
  const servers = useScreenQuery(serversRead, { onForeground: false });
  const oauthClients = useScreenQuery(oauthClientsRead, { onForeground: false });
  const server = servers.data?.find((item) => item.id === id) ?? null;
  const parentHeader = server?.headerKeys[0] ?? "";
  const loadFailure = servers.error ?? oauthClients.error;
  const [edits, setDraft] = useState<Draft>(emptyDraft);
  const draft = {
    ...edits,
    oauthClientRefId: liveSavedClientRef(edits.oauthClientRefId, oauthClients.data),
  };
  const failure = (error: Error) => errorText(error, t`Could not add account`);
  const add = useSave({
    save: (next: Draft, send) =>
      send(
        "mcp/servers/addAccount",
        // A header typed without a name goes under the one the server sends.
        mcpServerAccountInput(id, { ...next, headerName: next.headerName || parentHeader }),
      ),
    stale: [serversRead.queryKey, oauthClientsRead.queryKey],
    // The account's own screen is where it signs in.
    onSaved: (account) => router.replace({ pathname: "/mcp-server", params: { id: account.id } }),
    onFailed: (error) => announceToScreenReader(failure(error)),
    closesScreen: true,
  });

  useScreenHeader({
    title: server ? t`Add ${server.name} account` : "",
    action: {
      label: t`Add`,
      disabled: !server || !draft.name.trim() || !mcpSavedOAuthClientValid(draft),
      busy: add.pending,
      onPress: () => add.run(draft),
    },
  });

  function edit(patch: Partial<Draft>) {
    add.reset();
    setDraft((current) => ({ ...current, ...patch }));
  }

  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <SettingsGroup label={t`Account name`}>
        <SettingsInputRow
          key="name"
          accessibilityLabel={t`Account name`}
          placeholder={t`e.g. Work`}
          editable={!add.pending}
          maxLength={60}
          value={draft.name}
          onChangeText={(name) => edit({ name })}
        />
      </SettingsGroup>
      <McpHeaderGroup
        draft={draft}
        edit={edit}
        busy={add.pending}
        stored={false}
        namePlaceholder={parentHeader || undefined}
      />
      <McpOAuthClientGroup
        draft={draft}
        edit={edit}
        busy={add.pending}
        personal
        savedClients={oauthClients.data}
        redirectUri={server?.oauthRedirectUri}
        authorizationServer={server?.oauthAuthorizationServer}
      />
      {add.error || loadFailure ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {add.error ? failure(add.error) : errorText(loadFailure, t`Could not load MCP servers`)}
        </Text>
      ) : null}
      {loadFailure && !servers.isFetching && !oauthClients.isFetching ? (
        <NativeActionButton
          fill={false}
          label={t`Retry`}
          onPress={() => {
            void servers.refetch();
            void oauthClients.refetch();
          }}
          prominence="secondary"
        />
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
