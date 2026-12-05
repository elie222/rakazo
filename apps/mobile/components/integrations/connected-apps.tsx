import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type {
  CapabilityInstall,
  McpServer,
  McpServerConnection,
  McpServerGroup,
} from "@rakazo/contracts";
import { mcpServerConnection, mcpServerNeedsSignIn, pickedMcpGroupApps } from "@rakazo/contracts";
import { mcpServerStatusLabel } from "@rakazo/i18n/plugin-catalog";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { PluginParams } from "../../lib/integrations/plugin-marketplace";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { Chevron } from "../ui/row-accessories";
import { ConnectorIcon } from "./connector-icon";
import { createIntegrationsStyles, LOGO_SIZE } from "./integrations-styles";
import { PluginIcon } from "./plugin-icon";

function InstalledPluginRow({
  params,
  summary,
  signIn,
  onOpenPlugin,
}: {
  params: PluginParams;
  summary: string;
  signIn: boolean;
  onOpenPlugin: (params: PluginParams) => void;
}) {
  const styles = useThemedStyles(createIntegrationsStyles);
  const { t } = useLingui();
  return (
    <Pressable
      testID="installed-plugin"
      accessibilityRole="button"
      accessibilityLabel={params.name}
      onPress={() => onOpenPlugin(params)}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <PluginIcon logo={params.logo} name={params.name} site={params.site} size={LOGO_SIZE} />
      <View style={styles.grow}>
        <Text numberOfLines={1} style={styles.title}>
          {params.name}
        </Text>
        <Text numberOfLines={1} style={styles.secondary}>
          {summary}
        </Text>
      </View>
      {signIn ? (
        <NativeActionButton
          fill={false}
          label={t`Sign in`}
          onPress={() => onOpenPlugin(params)}
          prominence="secondary"
        />
      ) : null}
    </Pressable>
  );
}

/** How a connection stands, as a colored label with its symbol. */
export function ConnectionStatus({ state }: { state: McpServerConnection }) {
  const styles = useThemedStyles(createIntegrationsStyles);
  const tokens = mobileTokens();
  const warning = state === "needs_sign_in" || state === "needs_client";
  const color =
    state === "connected"
      ? tokens.success
      : warning
        ? tokens.warning
        : state === "not_working"
          ? tokens.destructive
          : native.secondaryLabel;
  const symbol =
    state === "connected"
      ? { ios: "checkmark", android: "checkmark" as const }
      : warning
        ? { ios: "exclamationmark.triangle", android: "warning-outline" as const }
        : state === "not_working"
          ? { ios: "exclamationmark.circle", android: "alert-circle-outline" as const }
          : null;
  return (
    <View style={styles.connectionStatus}>
      {symbol ? (
        <View
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <NativeSymbol {...symbol} size={14} color={color} />
        </View>
      ) : null}
      <Text style={[styles.secondary, { color }]}>{mcpServerStatusLabel(state)}</Text>
    </View>
  );
}

/** A saved MCP server, how its connection stands, and its sign-in when it needs one. */
export function SavedServerRow({
  server,
  pending,
  oauthServerId,
  onAuthorize,
}: {
  server: McpServer;
  pending: string | null;
  /** A server just added to sign in to, offered Connect before it has ever been signed in. */
  oauthServerId: string | null;
  onAuthorize: (serverId: string) => void;
}) {
  const router = useRouter();
  const styles = useThemedStyles(createIntegrationsStyles);
  const { t } = useLingui();
  const state = mcpServerConnection(server);
  return (
    // Connect sits beside the row's button, not inside it, so VoiceOver reaches both.
    <View testID="registered-mcp-server" style={styles.row}>
      <Pressable
        accessibilityRole="button"
        onPress={() => router.push({ pathname: "/mcp-server", params: { id: server.id } })}
        style={({ pressed }) => [styles.rowLink, pressed && styles.dimmed]}
      >
        <ConnectorIcon name={server.name} size={LOGO_SIZE} />
        <View style={styles.grow}>
          <Text numberOfLines={1} style={styles.title}>
            {server.name}
          </Text>
          {server.organization ? (
            <Text numberOfLines={1} style={styles.secondary}>
              {t`Organization`}
            </Text>
          ) : null}
        </View>
        <ConnectionStatus state={state} />
      </Pressable>
      {server.manageable !== false &&
      server.enabled &&
      state !== "connected" &&
      state !== "needs_client" &&
      (server.oauthStatus === "reconnect" || server.id === oauthServerId) ? (
        <NativeActionButton
          label={server.oauthStatus === "reconnect" ? t`Reconnect` : t`Connect`}
          fill={false}
          busy={pending === `oauth:${server.id}`}
          onPress={() => onAuthorize(server.id)}
          prominence="secondary"
        />
      ) : null}
    </View>
  );
}

export function sourceKindLabel(source: Pick<CapabilityInstall, "kind">) {
  return source.kind === "api" ? "OpenAPI" : source.kind === "graphql" ? "GraphQL" : "MCP";
}

/** Apps the deployment owner set up together: one sign-in connects the ones the person picks. */
function McpGroupRow({
  group,
  picks,
  pending,
  onTogglePick,
  onConnect,
  onDisconnect,
}: {
  group: McpServerGroup;
  picks: string[] | undefined;
  pending: string | null;
  onTogglePick: (groupId: string, picked: string[]) => void;
  onConnect: (group: McpServerGroup, picked: string[]) => void;
  onDisconnect: (group: McpServerGroup) => void;
}) {
  const styles = useThemedStyles(createIntegrationsStyles);
  const { t } = useLingui();
  const tokens = mobileTokens();
  const picked = pickedMcpGroupApps(group, picks);
  const adding = group.servers.some((server) => !server.connected && picked.includes(server.name));
  const busy = pending === `group:${group.id}`;
  const toggle = (name: string) =>
    onTogglePick(
      group.id,
      picked.includes(name)
        ? picked.filter((other) => other !== name)
        : group.servers
            .map((server) => server.name)
            .filter((other) => other === name || picked.includes(other)),
    );
  const color =
    group.status === "connected"
      ? tokens.success
      : group.status === "reconnect"
        ? tokens.warning
        : native.secondaryLabel;
  return (
    <View testID="mcp-server-group" style={styles.row}>
      <ConnectorIcon name={group.name} logo={group.logo} size={LOGO_SIZE} />
      <View style={styles.grow}>
        <Text numberOfLines={1} style={styles.title}>
          {group.name}
        </Text>
        <View style={styles.groupApps}>
          {group.servers.map((server) => {
            const checked = server.connected === true || picked.includes(server.name);
            return (
              <Pressable
                key={server.name}
                accessibilityRole="checkbox"
                accessibilityLabel={t`Connect ${server.name}`}
                // An app already connected stays: remove it from the apps list instead.
                accessibilityState={{ checked, disabled: server.connected === true || busy }}
                disabled={server.connected === true || pending !== null}
                onPress={() => toggle(server.name)}
                style={styles.groupApp}
              >
                <NativeSymbol
                  ios={checked ? "checkmark.square.fill" : "square"}
                  android={checked ? "checkbox" : "square-outline"}
                  size={16}
                  color={checked ? native.label : native.secondaryLabel}
                />
                <Text style={styles.secondary}>{server.name}</Text>
              </Pressable>
            );
          })}
        </View>
        {group.status === "none" ? null : (
          <Text style={[styles.secondary, { color }]}>
            {group.status === "connected" ? t`Connected` : t`Needs sign-in`}
          </Text>
        )}
      </View>
      {group.status === "connected" && !adding ? null : (
        <NativeActionButton
          label={
            group.status === "reconnect"
              ? t`Reconnect`
              : group.status === "connected"
                ? t`Add apps`
                : t`Connect`
          }
          fill={false}
          busy={busy}
          disabled={pending !== null || picked.length === 0}
          onPress={() => onConnect(group, picked)}
          prominence="secondary"
        />
      )}
      {group.status === "none" ? null : (
        <NativeActionButton
          label={t`Disconnect`}
          fill={false}
          disabled={pending !== null}
          onPress={() => onDisconnect(group)}
          prominence="destructive"
        />
      )}
    </View>
  );
}

/** What this account already has: connected apps, groups, plugins with a connector, saved servers, then custom sources. */
export function ConnectedApps({
  connectedCatalog,
  groups,
  groupPicks,
  onTogglePick,
  onConnectGroup,
  onDisconnectGroup,
  connectorPlugins,
  mcpServers,
  standaloneServers,
  sources,
  mcpError,
  pending,
  oauthServerId,
  pluginParamsFor,
  onOpenPlugin,
  onAuthorize,
  onRetry,
}: {
  /** Rows for the catalog apps already connected. */
  connectedCatalog: ReactNode[];
  groups: McpServerGroup[];
  groupPicks: Record<string, string[]>;
  onTogglePick: (groupId: string, picked: string[]) => void;
  onConnectGroup: (group: McpServerGroup, picked: string[]) => void;
  onDisconnectGroup: (group: McpServerGroup) => void;
  connectorPlugins: CapabilityInstall[];
  mcpServers: McpServer[];
  /** Servers no plugin installed. */
  standaloneServers: McpServer[];
  sources: CapabilityInstall[];
  mcpError: string | null;
  pending: string | null;
  oauthServerId: string | null;
  pluginParamsFor: (install: CapabilityInstall) => PluginParams;
  onOpenPlugin: (params: PluginParams) => void;
  onAuthorize: (serverId: string) => void;
  onRetry: () => void;
}) {
  const router = useRouter();
  const styles = useThemedStyles(createIntegrationsStyles);
  const { t } = useLingui();
  const apps =
    connectedCatalog.length +
    groups.length +
    connectorPlugins.length +
    standaloneServers.length +
    sources.length;
  if (!apps && !mcpError) return null;
  return (
    <View testID="connected-apps" style={styles.catalogStack}>
      <Text style={styles.section}>{t`Apps`}</Text>
      {mcpError ? (
        <View>
          <Text style={styles.error}>{mcpError}</Text>
          <NativeActionButton
            label={t`Retry`}
            fill={false}
            onPress={onRetry}
            prominence="secondary"
          />
        </View>
      ) : null}
      {connectedCatalog}
      {groups.map((group) => (
        <McpGroupRow
          key={group.id}
          group={group}
          picks={groupPicks[group.id]}
          pending={pending}
          onTogglePick={onTogglePick}
          onConnect={onConnectGroup}
          onDisconnect={onDisconnectGroup}
        />
      ))}
      {connectorPlugins.map((install) => {
        const servers = mcpServers.filter((server) => server.installId === install.id);
        return (
          <InstalledPluginRow
            key={install.id}
            params={pluginParamsFor(install)}
            summary={
              install.organization
                ? t`Organization`
                : servers.length === 1
                  ? t`1 connector`
                  : t`${ph({ count: servers.length })} connectors`
            }
            signIn={install.manageable !== false && servers.some(mcpServerNeedsSignIn)}
            onOpenPlugin={onOpenPlugin}
          />
        );
      })}
      {standaloneServers.map((server) => (
        <SavedServerRow
          key={server.id}
          server={server}
          pending={pending}
          oauthServerId={oauthServerId}
          onAuthorize={onAuthorize}
        />
      ))}
      {sources.map((source) => (
        <Pressable
          key={source.id}
          testID="tool-source"
          accessibilityRole="button"
          onPress={() => router.push({ pathname: "/tool-source", params: { id: source.id } })}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <ConnectorIcon name={source.name} size={LOGO_SIZE} />
          <View style={styles.grow}>
            <Text numberOfLines={1} style={styles.title}>
              {source.name}
            </Text>
            <Text numberOfLines={1} style={styles.secondary}>
              {sourceKindLabel(source)}
            </Text>
          </View>
          <Chevron />
        </Pressable>
      ))}
    </View>
  );
}
