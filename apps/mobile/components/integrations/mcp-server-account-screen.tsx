import { useLingui } from "@lingui/react/macro";
import { canReuseMcpOAuthClient, mcpQueryEditValid, mcpServerAccountInput } from "@rakazo/core";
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
import { SettingsGroup, SettingsInputRow, SettingsRow } from "../settings/settings-group";
import { LoadFailure } from "../ui/load-failure";
import { McpHeaderGroup } from "./mcp-header-group";
import { McpOAuthClientGroup } from "./mcp-oauth-client-group";

const emptyDraft = {
  name: "",
  queryName: "",
  queryValue: "",
  headerName: "",
  headerValue: "",
  oauthClientId: "",
  oauthClientSecret: "",
  oauthScope: "",
  oauthParams: "",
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
  const servers = useScreenQuery(serversRead, { onForeground: false });
  const server = servers.data?.find((item) => item.id === id) ?? null;
  const parentHeader = server?.headerKeys[0] ?? "";
  const loadFailure = servers.error;
  const [advanced, setAdvanced] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const failure = (error: Error) => errorText(error, t`Could not add account`);
  const add = useSave({
    save: (next: Draft, send) =>
      send(
        "mcp/servers/addAccount",
        // A header typed without a name goes under the one the server sends.
        mcpServerAccountInput(id, { ...next, headerName: next.headerName || parentHeader }, server),
      ),
    stale: [serversRead.queryKey],
    // The account's own screen is where it signs in.
    onSaved: (account) => router.replace({ pathname: "/mcp-server", params: { id: account.id } }),
    onFailed: (error) => announceToScreenReader(failure(error)),
    closesScreen: true,
  });

  useScreenHeader({
    title: server ? t`Add ${server.name} account` : "",
    action: {
      label: t`Add`,
      disabled: !server || !draft.name.trim() || !mcpQueryEditValid(draft),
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
      {server && canReuseMcpOAuthClient(server, server.endpoint) && !advanced ? (
        <SettingsGroup>
          <SettingsRow title={t`Advanced`} chevron="down" onPress={() => setAdvanced(true)} />
        </SettingsGroup>
      ) : (
        <>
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
            redirectUri={server?.oauthRedirectUri}
            authorizationServer={server?.oauthAuthorizationServer}
          />
        </>
      )}
      {loadFailure && !servers.isFetching && !add.error ? (
        <LoadFailure
          message={errorText(loadFailure, t`Could not load MCP servers`)}
          onRetry={() => {
            void servers.refetch();
          }}
        />
      ) : add.error || loadFailure ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {add.error ? failure(add.error) : errorText(loadFailure, t`Could not load MCP servers`)}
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
