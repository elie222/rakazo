import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useAppConnectAccount } from "@rakazo/chat-ui/hooks";
import type { MessageBlock } from "@rakazo/contracts";
import {
  appConnectedInput,
  appConnectRequest,
  appConnectState,
  mcpPresetForBlock,
  mcpPresetFormState,
  mcpPresetInstallInput,
  waitForDeviceFlow,
  waitForSignIn,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import type { ViewProps } from "react-native";
import { AppState, Linking, StyleSheet, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { appConnectPresentation } from "../../lib/cards/app-connect";
import { finishMcpSignIn } from "../../lib/integrations/mcp-oauth";
import { native, useMobileTokens } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { McpOAuthClientSetup } from "../integrations/mcp-oauth-client-setup";
import { PluginIcon } from "../integrations/plugin-icon";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsRow } from "../settings/settings-group";
import { ThreadCard } from "./ThreadCard";

const styles = StyleSheet.create({
  deviceActions: { alignItems: "center", flexDirection: "row", gap: 8 },
  deviceCode: {
    fontVariant: ["tabular-nums"],
    letterSpacing: 1.5,
    ...typeScale.cardTitle,
  },
  deviceRow: {
    alignItems: "center",
    borderRadius: 10,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  tokenForm: { gap: 8 },
  tokenInput: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    ...typeScale.body,
  },
});

export function AppConnectCard({
  botId,
  threadId,
  messageId,
  block,
  accessibilityActions,
  onAccessibilityAction,
}: {
  botId: string;
  threadId?: string;
  messageId?: string;
  block: Extract<MessageBlock, { kind: "app_connect" }>;
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useLingui();
  const readOnly = useThreadReadOnly();
  const tokens = useMobileTokens();
  const [localStatus, setLocalStatus] = useState<"pending" | "connected">(block.status);
  const preset = mcpPresetForBlock(block);
  const [endpointUrl, setEndpointUrl] = useState(preset?.defaultUrl ?? "");
  const [token, setToken] = useState("");
  const {
    authMode: presetAuthMode,
    hasDeviceFlow,
    needsUrl,
    needsToken,
    needsForm,
    endpoint,
    token: trimmedToken,
    canSubmit,
  } = mcpPresetFormState(preset, { endpointUrl, token });
  const [devicePrompt, setDevicePrompt] = useState<{
    userCode: string;
    verificationUri: string;
  } | null>(null);
  const accountServers = useScreenQuery(rpcQuery("mcp/servers/list"), {
    enabled: Boolean(block.accountServerId || block.accountParentId),
  });
  const {
    appCard,
    accountName,
    setAccountName,
    canAdd,
    adding,
    loadingParent,
    retryParent,
    existing,
    connected,
    accountTitle,
    canEdit,
    showAccountActions,
    missingName,
    oauthSetupServer,
    setOauthSetupServer,
    accountRequest,
  } = useAppConnectAccount(block, endpoint, threadId, messageId, accountServers, botId);
  const [advanced, setAdvanced] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [slowWaiting, setSlowWaiting] = useState(false);
  const connectionAttempt = useRef<AbortController | null>(null);
  const connections = useScreenQuery(rpcQuery("connections/list"), {
    enabled: Boolean(block.organizationConnectionId),
  }).data;
  const { canAuthorize, status } = appConnectState(block, connections, localStatus);

  useEffect(() => () => connectionAttempt.current?.abort(), []);

  const connect = useSave({
    save: async (
      {
        endpoint,
        credential,
        editClient,
        selectedId,
      }: { endpoint: string; credential: string; editClient?: boolean; selectedId?: string },
      send,
    ) => {
      if (!threadId) return false;
      connectionAttempt.current?.abort();
      const controller = new AbortController();
      connectionAttempt.current = controller;
      setSlowWaiting(false);
      const completeCard = async () => {
        // The sidebar shows connected apps; it reads them again now rather than on its next visit,
        // keeping what it shows until the new answer arrives.
        void refreshRpcQueries("connections/list");
        if (appCard) return true;
        await send("onboarding/appConnected", appConnectedInput(botId, threadId, block, messageId));
        return !controller.signal.aborted;
      };
      try {
        if (preset) {
          if (hasDeviceFlow) {
            const started = await send("capabilities/deviceFlow/begin", { presetId: preset.id });
            if (controller.signal.aborted) return false;
            setDevicePrompt({
              userCode: started.userCode,
              verificationUri: started.verificationUri,
            });
            setCopiedCode(false);
            void bestEffort("copy device code", Clipboard.setStringAsync(started.userCode));
            void openExternalUrl(started.verificationUri);
            const result = await waitForDeviceFlow(
              started.sessionToken,
              (input) => send("capabilities/deviceFlow/poll", input),
              {
                signal: controller.signal,
                intervalSeconds: started.interval,
                expiresInSeconds: started.expiresIn,
                whenBack: (read) => {
                  const subscription = AppState.addEventListener("change", (state) => {
                    if (state === "active") read();
                  });
                  return () => subscription.remove();
                },
              },
            );
            if (controller.signal.aborted) return false;
            setDevicePrompt(null);
            if (result.status === "connected") {
              return await completeCard();
            }
            if (result.status === "expired") {
              throw new Error(t`Sign-in expired. Try again.`);
            }
            if (result.status === "denied") {
              throw new Error(t`Sign-in cancelled. Try again.`);
            }
            return false;
          }
          if (presetAuthMode === "oauth") {
            const { onServer, ...request } = accountRequest(
              !!editClient,
              controller.signal,
              selectedId,
            );
            const started = await send("mcp/servers/connect", {
              name: preset.name,
              endpoint,
              client: "mobile",
              botId,
              ...request,
            });
            onServer(started);
            if (started.setupRequired) return false;
            const result = await finishMcpSignIn(send, started.signIn, controller.signal);
            if (controller.signal.aborted) return false;
            if (result === "connected" || result === "already_connected")
              return await completeCard();
            if (result === "authorization_not_requested")
              throw new Error(t`This server did not request browser authorization.`);

            return false;
          }
          await send(
            "capabilities/install",
            mcpPresetInstallInput(
              { ...preset, url: endpoint },
              needsToken ? credential : undefined,
            ),
          );
          if (controller.signal.aborted) return false;
          return await completeCard();
        }
        const request = appConnectRequest(block);
        const started = await send(request.procedure, request.input);
        if (controller.signal.aborted) return false;
        if (started.authorizationUrl) await Linking.openURL(started.authorizationUrl);
        const result = await waitForSignIn(
          started.connectionId,
          (input) => send("connections/complete", input),
          {
            signal: controller.signal,
            onSlow: () => setSlowWaiting(true),
            whenBack: (read) => {
              const subscription = AppState.addEventListener("change", (state) => {
                if (state === "active") read();
              });
              return () => subscription.remove();
            },
          },
        );
        if (result.status === "connected") {
          return await completeCard();
        }
        return false;
      } finally {
        if (connectionAttempt.current === controller) {
          connectionAttempt.current = null;
          setSlowWaiting(false);
        }
      }
    },
    onSaved: (connected) => {
      if (!connected) return;
      setToken("");
      setLocalStatus("connected");
    },
  });

  const finishOAuthSetup = useSave({
    save: async (_: undefined, send) => {
      if (!threadId) return;
      setOauthSetupServer(null);
      setLocalStatus("connected");
      void refreshRpcQueries("connections/list");
      if (appCard) return;
      await bestEffort(
        "notify connected app",
        send("onboarding/appConnected", appConnectedInput(botId, threadId, block, messageId)),
      );
    },
  });

  const busy = connect.pending && !slowWaiting;
  const view = appConnectPresentation({ ...block, status }, busy);

  const actionable =
    view.showAuthorize && !readOnly && threadId && canAuthorize && !oauthSetupServer;
  const choosing = !adding && existing;
  const multiple = !adding && connected.length > 1;
  const nameLabel = existing ? t`Account name (optional)` : t`Account name`;

  function primaryAction() {
    if (busy) return { label: view.actionLabel };
    if (choosing) {
      if (choosing.label) {
        return {
          label: t`Use this account`,
          accessibilityLabel: t`Use ${ph({ account: choosing.label })}`,
        };
      }
      return { label: t`Use connected account` };
    }
    if (adding) return { label: t`Add account` };
    if (block.organizationConnectionId) return { label: t`Reconnect` };
    if (block.accountParentId) return { label: t`Sign in` };
    return { label: view.actionLabel, accessibilityLabel: t`Connect ${ph({ name: block.name })}` };
  }

  function authorize() {
    if (readOnly || !threadId || !canAuthorize) return;
    if (preset && !canSubmit) return;
    connect.run({
      endpoint,
      credential: trimmedToken,
      selectedId: choosing ? choosing.id : undefined,
    });
  }

  return (
    <ThreadCard
      sizing="fill"
      gap={8}
      accessibilityLabel={t`${ph({ name: block.name })} connection`}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <PluginIcon name={block.name} logo={block.logo} site={preset?.site} size={40} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            accessibilityActions={accessibilityActions}
            onAccessibilityAction={onAccessibilityAction}
            style={{ color: tokens.foreground, ...typeScale.cardTitle }}
          >
            {accountTitle ?? view.title}
          </Text>
          <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>
            {block.organizationConnectionId
              ? t`Organization`
              : actionable && !adding && connected.length
                ? (!multiple && choosing && choosing.label) || t`Choose an account`
                : actionable && adding
                  ? t`Add another account`
                  : view.description}
          </Text>
        </View>
        {!view.showAuthorize ? (
          <Text
            style={{ color: tokens.success, ...typeScale.secondary, fontWeight: fontWeight.medium }}
          >
            {view.actionLabel}
          </Text>
        ) : block.organizationConnectionId && !canAuthorize ? (
          <Text
            style={{ color: tokens.mutedForeground, ...typeScale.secondary }}
          >{t`Needs sign-in`}</Text>
        ) : null}
      </View>
      {actionable && !needsForm ? (
        retryParent ? (
          <NativeActionButton label={t`Retry loading accounts`} onPress={retryParent} />
        ) : (
          <>
            {adding ? (
              <>
                <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>
                  {nameLabel}
                </Text>
                <TextInput
                  accessibilityLabel={nameLabel}
                  maxLength={60}
                  value={accountName ?? ""}
                  editable={!busy}
                  onChangeText={setAccountName}
                  style={[
                    styles.tokenInput,
                    { borderColor: tokens.border, color: tokens.foreground },
                  ]}
                />
              </>
            ) : null}
            {!adding && (multiple || !existing)
              ? connected.map((row) => (
                  <NativeActionButton
                    key={row.id}
                    fill
                    prominence="secondary"
                    label={
                      row.label ? t`Use ${ph({ account: row.label })}` : t`Use original account`
                    }
                    disabled={busy}
                    onPress={() => connect.run({ endpoint, credential: "", selectedId: row.id })}
                  />
                ))
              : null}
            {!multiple || !existing ? (
              <NativeActionButton
                {...primaryAction()}
                busy={busy}
                disabled={busy || loadingParent || missingName}
                onPress={authorize}
              />
            ) : null}
            {showAccountActions && canAdd ? (
              <NativeActionButton
                fill
                prominence={multiple ? "quiet" : "secondary"}
                disabled={busy}
                label={
                  adding ? t`Cancel` : connected.length ? t`Add another account` : t`Add account`
                }
                onPress={() => setAccountName(adding ? null : "")}
              />
            ) : null}
            {showAccountActions && canEdit && !adding ? (
              <>
                <SettingsRow
                  title={t`Advanced`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: advanced }}
                  chevron={advanced ? "down" : "right"}
                  onPress={() => setAdvanced(!advanced)}
                />
                {advanced ? (
                  <NativeActionButton
                    fill
                    prominence="secondary"
                    disabled={busy}
                    label={t`Edit OAuth client`}
                    onPress={() => connect.run({ endpoint, credential: "", editClient: true })}
                  />
                ) : null}
              </>
            ) : null}
          </>
        )
      ) : null}
      {view.showAuthorize && devicePrompt ? (
        <View style={[styles.deviceRow, { backgroundColor: native.fillPressed }]}>
          <Text selectable style={[styles.deviceCode, { color: tokens.foreground }]}>
            {devicePrompt.userCode}
          </Text>
          <View style={styles.deviceActions}>
            <NativeActionButton
              fill={false}
              prominence="secondary"
              label={copiedCode ? t`Copied` : t`Copy`}
              onPress={() => {
                void bestEffort(
                  "copy device code",
                  Clipboard.setStringAsync(devicePrompt.userCode),
                );
                setCopiedCode(true);
              }}
            />
            <NativeActionButton
              fill={false}
              prominence="secondary"
              label={t`Open`}
              onPress={() => void openExternalUrl(devicePrompt.verificationUri)}
            />
          </View>
        </View>
      ) : null}
      {view.showAuthorize && oauthSetupServer && !readOnly && threadId && canAuthorize ? (
        <McpOAuthClientSetup
          server={oauthSetupServer}
          botId={botId}
          card={appCard}
          stale={[["rpc", "mcp/servers/list"]]}
          onDone={() => finishOAuthSetup.run(undefined)}
          onCancel={() => setOauthSetupServer(null)}
        />
      ) : null}
      {actionable && needsForm ? (
        <View style={styles.tokenForm}>
          {needsUrl ? (
            <TextInput
              value={endpointUrl}
              onChangeText={setEndpointUrl}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              accessibilityLabel={t`Server URL`}
              placeholder={preset?.urlPlaceholder ?? t`https://example.com/mcp`}
              placeholderTextColor={native.tertiaryLabel}
              style={[styles.tokenInput, { borderColor: tokens.border, color: tokens.foreground }]}
            />
          ) : null}
          {needsToken ? (
            <TextInput
              value={token}
              onChangeText={setToken}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              placeholder={
                preset?.kind === "api"
                  ? t`API key`
                  : preset?.credentialHelpUrl
                    ? t`Personal access token`
                    : t`Bearer token`
              }
              placeholderTextColor={native.tertiaryLabel}
              style={[styles.tokenInput, { borderColor: tokens.border, color: tokens.foreground }]}
            />
          ) : null}
          {preset?.connectHint ? (
            <Text style={{ color: tokens.mutedForeground, ...typeScale.caption }}>
              {preset.connectHint}
            </Text>
          ) : null}
          {needsToken && preset?.credentialHelpUrl ? (
            <NativeActionButton
              fill
              prominence="secondary"
              label={
                preset.kind === "api" ? t`Get your API key` : t`Create a personal access token`
              }
              onPress={() => {
                const helpUrl = preset.credentialHelpUrl;
                if (helpUrl) void openExternalUrl(helpUrl);
              }}
            />
          ) : null}
          <NativeActionButton
            label={busy ? t`Connecting…` : t`Connect`}
            accessibilityLabel={t`Connect ${ph({ name: block.name })}`}
            busy={busy}
            disabled={busy || !canSubmit}
            onPress={authorize}
          />
        </View>
      ) : null}
      {connect.error ? (
        <Text style={{ color: tokens.destructive, ...typeScale.caption }}>
          {errorText(connect.error, t`Could not authorize this app`)}
        </Text>
      ) : null}
    </ThreadCard>
  );
}
