import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { McpServer } from "@rakazo/contracts";
import { mcpServerConnection, mcpServerNeedsSignIn } from "@rakazo/contracts";
import type {
  AppPermissionTool,
  McpServerAccess,
  McpToolDraft,
  RemoteMcpServerEdit,
} from "@rakazo/core";
import {
  mcpAdvancedInUse,
  mcpHeaderEditValid,
  mcpPresetForEndpoint,
  mcpServerTakesAccounts,
  mcpToolAccess,
  remoteMcpServerChanged,
  remoteMcpServerEdit,
  remoteMcpServerUpdate,
  sameMcpServerAccess,
} from "@rakazo/core";
import { mcpServerStatusLabel } from "@rakazo/i18n/plugin-catalog";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { BotAvatar } from "../../components/bots/bot-avatar";
import { McpHeaderGroup } from "../../components/integrations/mcp-header-group";
import { McpOAuthClientGroup } from "../../components/integrations/mcp-oauth-client-group";
import { McpServerAccountScreen } from "../../components/integrations/mcp-server-account-screen";
import { ToolPermissions } from "../../components/integrations/tool-permissions";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeSegmentedControl } from "../../components/native/native-segmented-control";
import { NativeSymbol } from "../../components/native/native-symbol";
import {
  SettingsFooter,
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { SpaceAvailabilityPicker } from "../../components/settings/space-availability";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { selectedSpaceId } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { signInToMcpServer } from "../../lib/integrations/mcp-oauth";
import { announceToScreenReader } from "../../lib/native/announce";
import { useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { formRead, queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

type Draft = RemoteMcpServerEdit & { access: McpServerAccess };

/** One MCP server added to the account: its name, URL, token and which bots can use it. */
export default function McpServerRoute() {
  const { id, accountOf } = useLocalSearchParams<{ id?: string; accountOf?: string }>();
  if (accountOf) return <McpServerAccountScreen id={accountOf} />;
  // Another server opened in the same screen starts from its own settings.
  return <McpServerScreen key={id} id={id ?? ""} />;
}

function McpServerScreen({ id }: { id: string }) {
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const serversRead = formRead(rpcQuery("mcp/servers/list"));
  const botsRead = formRead(rpcQuery("bots/list"));
  const assignmentsRead = formRead(rpcQuery("mcp/assignments/all"));
  // A new read never replaces the draft, and a foreground read picks up a finished install.
  const servers = useScreenQuery(serversRead);
  const botsQuery = useScreenQuery(botsRead, { onForeground: false });
  const assignments = useScreenQuery(assignmentsRead, { onForeground: false });
  const chosenSpaceId = selectedSpaceId();
  const me = useScreenQuery(rpcQuery("me"), { enabled: !chosenSpaceId, onForeground: false });
  const actingSpaceId = chosenSpaceId ?? me.data?.spaceId;
  const server = servers.data?.find((item) => item.id === id) ?? null;
  const accessRead = rpcQuery("mcp/servers/spaceAccess");
  const access = useScreenQuery(accessRead, {
    enabled: Boolean(server?.organization && server.manageable),
  });
  const shared = access.data?.servers.find((item) => item.id === id);
  // An older API leaves `manageable` out, and every server it lists is the member's own.
  const manageable = server?.manageable !== false;
  const bots = (botsQuery.data ?? []).filter((bot) => !bot.archivedAt);
  const savedAccess: McpServerAccess = {
    allBots: server?.allBots ?? false,
    botIds: bots
      .filter((bot) =>
        (assignments.data ?? []).some((row) => row.botId === bot.id && row.serverId === id),
      )
      .map((bot) => bot.id),
  };
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const autoOpenedAdvanced = useRef(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const probe = manageable && server?.health.status === "ok" && Boolean(server.health.toolCount);
  const showTools = probe || (manageable && server?.organizationTools !== undefined);
  // Listing can start a server. Use the server's probe deadline and fetch only on demand.
  const toolsRead = rpcQuery("mcp/servers/tools", { id }, undefined, { timeoutMs: null });
  const tools = useScreenQuery(
    { ...toolsRead, queryKey: [...toolsRead.queryKey, server?.revision] },
    { enabled: toolsOpen && probe, onFocus: false, onForeground: false },
  );
  const saved = server ? remoteMcpServerEdit(server) : null;
  const draft: Draft = {
    name: "",
    endpoint: "",
    token: "",
    transport: "streamable_http",
    headerName: "",
    headerValue: "",
    oauthClientId: "",
    oauthClientSecret: "",
    oauthScope: "",
    oauthParams: "",
    verbatimResults: false,
    ...saved,
    access: savedAccess,
    ...edits,
  };
  const direct = mcpPresetForEndpoint(server?.endpoint)?.directSignIn;
  const remote = server ? server.transport !== "stdio" : false;
  const accounts = (servers.data ?? []).filter((item) => item.accountOfId === id);
  const accountOfName = servers.data?.find((item) => item.id === server?.accountOfId)?.name;
  const takesAccounts = Boolean(server && mcpServerTakesAccounts(server, actingSpaceId));
  const configChanged = Boolean(server && remote && remoteMcpServerChanged(server, draft));
  const accessChanged = !sameMcpServerAccess(draft.access, savedAccess);

  const saveFailure = (failure: Error) => errorText(failure, t`Could not save`);
  const save = useSave({
    save: async (next: Draft, send) => {
      if (!server) return;
      const config = configChanged ? remoteMcpServerUpdate(server, next) : null;
      const access = accessChanged ? next.access : undefined;
      // Settings and access go in one save, so neither is ever kept without the other.
      if (config && access) await send("mcp/servers/save", { id, config, access });
      else if (config) await send("mcp/servers/update", { id, config });
      else if (access) await send("mcp/servers/agents", { id, ...access });
    },
    stale: [serversRead.queryKey, assignmentsRead.queryKey],
    onSaved: () => setEdits({}),
    onFailed: (failure) => announceToScreenReader(saveFailure(failure)),
  });
  const test = useSave({
    save: (_, send) => send("mcp/servers/test", { id }),
    stale: [serversRead.queryKey],
  });
  const signIn = useSave({
    save: (_: undefined, send) => signInToMcpServer(send, id),
    stale: [serversRead.queryKey],
  });
  const disconnect = useSave({
    save: (_, send) => send("mcp/oauth/disconnect", { serverId: id }),
    stale: [serversRead.queryKey],
    onSaved: () => setToolsOpen(false),
  });
  const remove = useSave({
    save: (_, send) => send("mcp/servers/remove", { id }),
    onSaved: () => router.back(),
    closesScreen: true,
  });
  const busy =
    save.pending || test.pending || signIn.pending || disconnect.pending || remove.pending;
  // A server deleted elsewhere leaves nothing to show or edit. Only a list that was just read
  // says so: one still being read, or one whose new read failed, may be out of date.
  const gone = servers.isSuccess && !servers.isFetching && !server && !remove.pending;
  useEffect(() => {
    if (gone) router.back();
  }, [gone, router]);
  const loadFailure = servers.error ?? botsQuery.error ?? assignments.error;
  const error = save.error
    ? saveFailure(save.error)
    : test.error
      ? errorText(test.error, t`Could not test MCP server`)
      : signIn.error
        ? errorText(signIn.error, t`Could not start MCP OAuth`)
        : disconnect.error
          ? errorText(disconnect.error, t`Could not disconnect`)
          : remove.error
            ? errorText(remove.error, t`Could not delete MCP server`)
            : loadFailure
              ? errorText(loadFailure, t`Could not load MCP servers`)
              : null;
  // Access is saved whole, so it waits for every bot and assignment to load.
  const ready = Boolean(server && botsQuery.data && assignments.data);
  const valid =
    Boolean(draft.name.trim()) &&
    (!remote ||
      (Boolean(draft.endpoint.trim()) &&
        !!server &&
        mcpHeaderEditValid(server.headerKeys, draft.headerName, draft.headerValue)));

  useScreenHeader({
    title: server?.name ?? "",
    action: manageable
      ? {
          label: t`Save`,
          disabled: !ready || !valid || !(configChanged || accessChanged),
          busy,
          onPress: () => save.run(draft),
        }
      : null,
  });

  function edit(patch: Partial<Draft>) {
    save.reset();
    test.reset();
    signIn.reset();
    disconnect.reset();
    remove.reset();
    setEdits((current) => ({ ...current, ...patch }));
  }

  function toggleBot(botId: string) {
    const { botIds } = draft.access;
    edit({
      access: {
        allBots: false,
        botIds: botIds.includes(botId)
          ? botIds.filter((item) => item !== botId)
          : [...botIds, botId],
      },
    });
  }

  function confirmDelete() {
    if (!server) return;
    Alert.alert(t`Delete ${ph({ name: server.name })}?`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      { text: t`Delete`, style: "destructive", onPress: () => remove.run() },
    ]);
  }

  function confirmDisconnect() {
    if (!server) return;
    Alert.alert(t`Disconnect ${ph({ name: server.name })}?`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      { text: t`Disconnect`, style: "destructive", onPress: () => disconnect.run() },
    ]);
  }

  const state = server ? mcpServerConnection(server) : null;
  useEffect(() => {
    if (state === "needs_client" && !autoOpenedAdvanced.current) {
      autoOpenedAdvanced.current = true;
      setAdvancedOpen(true);
    }
  }, [state]);

  // Only the API knows the web origin its callback is served from; an older one leaves it out.

  return (
    <SettingsScreen
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      {!server && servers.isFetching ? <LoadingIndicator accessibilityLabel={t`Loading…`} /> : null}
      {server && state ? (
        <>
          <SettingsGroup>
            <SettingsRow
              key="status"
              title={t`Status`}
              value={test.pending ? t`Checking…` : mcpServerStatusLabel(state)}
              detail={state === "not_working" ? (server.health.message ?? undefined) : undefined}
            />
            {showTools ? (
              <SettingsRow
                key="tools"
                title={t`Tool permissions`}
                chevron={toolsOpen ? "down" : "right"}
                accessibilityState={{ expanded: toolsOpen }}
                onPress={() => setToolsOpen((open) => !open)}
              />
            ) : null}
            {/* Without a client ID sign-in is refused; its fields are under Advanced. */}
            {manageable && remote && state !== "needs_client" && mcpServerNeedsSignIn(server) ? (
              <SettingsRow
                key="sign-in"
                title={server.oauthStatus === "reconnect" ? t`Reconnect` : t`Connect`}
                tinted
                // Signing in uses the saved client, so it waits until edits to it are saved.
                disabled={busy || configChanged || accessChanged || (direct && !ready)}
                onPress={() => signIn.run(undefined)}
              />
            ) : null}
            {manageable && remote && server.oauthStatus === "connected" ? (
              <SettingsRow
                key="disconnect"
                title={t`Disconnect`}
                tinted
                disabled={busy || configChanged || accessChanged}
                onPress={confirmDisconnect}
              />
            ) : null}
            {manageable ? (
              <SettingsRow
                key="test"
                title={t`Test connection`}
                tinted
                // A test checks the saved settings, so it waits until edits to them are saved.
                disabled={busy || configChanged || server.health.status === "installing"}
                onPress={() => test.run()}
              />
            ) : null}
          </SettingsGroup>
          {showTools && toolsOpen ? (
            <ServerTools
              server={server}
              tools={probe ? tools.data : []}
              error={probe ? tools.error : null}
            />
          ) : null}
          {ready && manageable && server.organization && shared ? (
            <SpaceAvailabilityPicker
              kind="mcpServer"
              id={server.id}
              availability={shared.availability}
              options={access.data?.spaces}
              stale={[serversRead.queryKey, accessRead.queryKey]}
            />
          ) : null}
          {/* An organization's server reaches every agent, so who can use it is not a choice. */}
          {ready && manageable && !server.organization ? (
            <SettingsGroup label={t`Bots`}>
              <View key="scope" style={styles.segment}>
                <NativeSegmentedControl
                  accessibilityLabel={t`Bots`}
                  disabled={busy}
                  value={draft.access.allBots ? "all" : "chosen"}
                  onChange={(value) =>
                    edit({ access: { ...draft.access, allBots: value === "all" } })
                  }
                  options={[
                    { value: "all", label: t`All bots` },
                    { value: "chosen", label: t`Chosen bots` },
                  ]}
                />
              </View>
              {draft.access.allBots
                ? null
                : bots.map((bot) => (
                    <SettingsRow
                      key={bot.id}
                      title={bot.name}
                      leading={
                        <BotAvatar
                          color={bot.color}
                          avatarSet={bot.avatarSet}
                          identity={bot.id}
                          size={28}
                          status={bot.status}
                        />
                      }
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: draft.access.botIds.includes(bot.id) }}
                      disabled={busy}
                      onPress={() => toggleBot(bot.id)}
                      trailing={
                        draft.access.botIds.includes(bot.id) ? (
                          <NativeSymbol ios="checkmark" android="checkmark" size={16} />
                        ) : null
                      }
                    />
                  ))}
            </SettingsGroup>
          ) : null}
          {direct &&
          ready &&
          manageable &&
          !server.organization &&
          !server.accountOfId &&
          !server.installId &&
          server.availability ? (
            <SpaceAvailabilityPicker
              kind="mcpServer"
              id={server.id}
              availability={server.availability}
              stale={[serversRead.queryKey]}
            />
          ) : null}
          <SettingsGroup label={t`Accounts`}>
            {accounts.map((account) => (
              <SettingsRow
                key={account.id}
                title={account.name}
                value={mcpServerStatusLabel(mcpServerConnection(account))}
                chevron="right"
                disabled={busy}
                onPress={() => router.push({ pathname: "/mcp-server", params: { id: account.id } })}
              />
            ))}
            {takesAccounts ? (
              <SettingsRow
                key="add-account"
                title={t`Add account`}
                tinted
                disabled={busy}
                onPress={() => router.push({ pathname: "/mcp-server", params: { accountOf: id } })}
              />
            ) : null}
          </SettingsGroup>
          {!manageable ? (
            <SettingsGroup label={t`Server`}>
              <SettingsRow key="address" title={server.endpoint ?? server.command ?? server.slug} />
            </SettingsGroup>
          ) : direct && !advancedOpen ? null : remote ? (
            <SettingsGroup label={t`Server`}>
              <SettingsInputRow
                key="name"
                accessibilityLabel={t`Name`}
                placeholder={t`Name`}
                editable={!busy}
                maxLength={120}
                value={draft.name}
                onChangeText={(name) => edit({ name })}
              />
              {/* An account signs in at its server's address, which only the server edits. */}
              {server.accountOfId ? (
                <SettingsRow
                  key="endpoint"
                  accessibilityLabel={t`Server URL`}
                  title={server.endpoint ?? ""}
                  detail={accountOfName ? t`Set on ${accountOfName}.` : t`Set on its server.`}
                />
              ) : (
                <SettingsInputRow
                  key="endpoint"
                  accessibilityLabel={t`Server URL`}
                  placeholder="https://example.com/mcp"
                  editable={!busy}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  value={draft.endpoint}
                  onChangeText={(endpoint) => edit({ endpoint })}
                />
              )}
              <SettingsInputRow
                key="token"
                accessibilityLabel={t`Bearer token`}
                placeholder={server.hasSecret ? t`New bearer token` : t`Bearer token (optional)`}
                editable={!busy}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                value={draft.token}
                onChangeText={(token) => edit({ token })}
              />
            </SettingsGroup>
          ) : (
            <SettingsGroup label={t`Server`}>
              <SettingsRow key="command" title={server.command ?? server.slug} />
            </SettingsGroup>
          )}
          {manageable && remote ? (
            <SettingsGroup>
              <SettingsRow
                key="advanced"
                title={t`Advanced`}
                value={mcpAdvancedInUse(server) ? t`In use` : undefined}
                chevron={advancedOpen ? "down" : "right"}
                accessibilityState={{ expanded: advancedOpen }}
                onPress={() => setAdvancedOpen((open) => !open)}
              />
            </SettingsGroup>
          ) : null}
          {manageable && remote && advancedOpen ? (
            <>
              {server.accountOfId ? null : (
                <SettingsGroup label={t`Transport`}>
                  <View key="transport" style={styles.segment}>
                    <NativeSegmentedControl
                      accessibilityLabel={t`Transport`}
                      disabled={busy}
                      value={draft.transport}
                      onChange={(transport) => edit({ transport })}
                      options={[
                        { value: "streamable_http", label: "HTTP" },
                        { value: "sse", label: "SSE" },
                      ]}
                    />
                  </View>
                </SettingsGroup>
              )}
              <McpHeaderGroup
                draft={draft}
                edit={edit}
                busy={busy}
                stored={server.headerKeys.length > 0}
              />
              <McpOAuthClientGroup
                draft={draft}
                edit={edit}
                busy={busy}
                redirectUri={server.oauthRedirectUri}
                authorizationServer={server.oauthAuthorizationServer}
              />
              <SettingsGroup>
                <SettingsSwitch
                  key="verbatim"
                  label={t`Keep tool results whole`}
                  disabled={busy}
                  value={draft.verbatimResults}
                  onChange={(verbatimResults) => edit({ verbatimResults })}
                />
              </SettingsGroup>
            </>
          ) : null}
        </>
      ) : null}
      {loadFailure && !servers.isFetching && error ? (
        <LoadFailure
          message={error}
          onRetry={() => {
            void servers.refetch();
            void botsQuery.refetch();
            void assignments.refetch();
          }}
        />
      ) : error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {server && manageable ? (
        <NativeActionButton
          disabled={busy}
          fill={false}
          label={t`Delete`}
          onPress={confirmDelete}
          prominence="destructive"
        />
      ) : null}
    </SettingsScreen>
  );
}

function createStyles() {
  return StyleSheet.create({
    content: { padding: 16, gap: 20 },
    segment: { paddingHorizontal: 16, paddingVertical: 10 },
    error: { color: mobileTokens().destructive, fontSize: 13 },
  });
}

function ServerTools({
  server,
  tools,
  error,
}: {
  server: McpServer;
  tools: AppPermissionTool[] | undefined;
  error: Error | null;
}) {
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const [draft, setDraft] = useState<McpToolDraft>();
  const access = mcpToolAccess(server, tools ?? [], draft);
  const save = useSave({
    save: (_: undefined, send) => send("mcp/servers/organizationTools", access.request),
    stale: [rpcQuery("mcp/servers/list").queryKey],
    onSaved: () => setDraft(undefined),
    onFailed: () =>
      queryClient.invalidateQueries({ queryKey: rpcQuery("mcp/servers/list").queryKey }),
  });
  if (draft !== undefined)
    return (
      <SettingsGroup
        label={t`Organization access`}
        footer={
          access.stale && !save.pending
            ? t`This server changed. Cancel to review the latest tool access.`
            : save.error
              ? errorText(save.error, t`Could not save tool access`)
              : undefined
        }
      >
        <SettingsSwitch
          key="all"
          label={t`Allow all current and future tools`}
          value={draft.all}
          disabled={save.pending || access.stale}
          onChange={(all) => setDraft(access.setAll(all))}
        />
        {!draft.all
          ? access.choices.map(({ name, label, checked }) => (
              <SettingsSwitch
                key={`tool-${name}`}
                label={label}
                value={checked}
                disabled={save.pending || access.stale}
                onChange={() => setDraft(access.toggle(name))}
              />
            ))
          : null}
        <SettingsRow
          key="save"
          title={t`Save organization access`}
          tinted
          disabled={save.pending || access.stale}
          onPress={() => save.run(undefined)}
        />
        <SettingsRow
          key="cancel"
          title={t`Cancel`}
          disabled={save.pending}
          onPress={() => {
            save.reset();
            setDraft(undefined);
          }}
        />
      </SettingsGroup>
    );
  return (
    <>
      {server.organizationTools !== undefined ? (
        <SettingsGroup>
          <SettingsRow
            title={t`Edit organization access`}
            tinted
            onPress={() => setDraft(access.edit)}
          />
        </SettingsGroup>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {errorText(error, t`Could not load permissions`)}
        </Text>
      ) : !tools ? (
        <LoadingIndicator
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={t`Loading tool permissions…`}
        />
      ) : !tools.length && server.organizationTools === undefined ? (
        <SettingsFooter>{t`No configurable tools.`}</SettingsFooter>
      ) : access.personal.length ? (
        <ToolPermissions tools={access.personal} slug={server.slug} compact />
      ) : null}
    </>
  );
}
