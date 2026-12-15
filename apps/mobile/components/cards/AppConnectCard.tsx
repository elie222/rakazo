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
import { finishMcpSignIn, signInToMcpServer } from "../../lib/integrations/mcp-oauth";
import { native, useMobileTokens } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { McpOAuthClientSetup } from "../integrations/mcp-oauth-client-setup";
import { PluginIcon } from "../integrations/plugin-icon";
import { NativeActionButton } from "../native/native-action-button";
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
  tokenActions: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    justifyContent: "space-between",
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
    enabled: Boolean(block.accountServerId),
  });
  const {
    appCard,
    accountName,
    setAccountName,
    accountId,
    accountTitle,
    adding,
    canEdit,
    showAccountActions,
    missingName,
    toggleAccount,
    oauthSetupServer,
    setOauthSetupServer,
    authorizeAccount,
  } = useAppConnectAccount(block, endpoint, threadId, messageId, accountServers, botId);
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
      }: { endpoint: string; credential: string; editClient?: boolean },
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
            const result = await authorizeAccount({
              editClient,
              signal: controller.signal,
              add: (input) => send("mcp/servers/addAccount", input),
              list: () => send("mcp/servers/list", undefined),
              signIn: async (serverId) => {
                if (serverId)
                  return signInToMcpServer(
                    send,
                    serverId,
                    endpoint,
                    controller.signal,
                    botId,
                    appCard,
                  );
                const started = await send("mcp/servers/connect", {
                  name: preset.name,
                  card: appCard,
                  endpoint,
                  client: "mobile",
                  botId,
                });
                return finishMcpSignIn(send, started.signIn, controller.signal);
              },
            });
            if (controller.signal.aborted) return false;
            if (result === "connected" || result === "already_connected")
              return await completeCard();
            if (result === "authorization_not_requested")
              throw new Error(t`This server did not request browser authorization.`);
            if (result === "unavailable") throw new Error(t`Could not load OAuth clients`);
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

  function authorize() {
    if (readOnly || !threadId || !canAuthorize) return;
    if (preset && !canSubmit) return;
    connect.run({ endpoint, credential: trimmedToken });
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
          <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }} numberOfLines={1}>
            {block.organizationConnectionId ? t`Organization` : view.description}
          </Text>
        </View>
        {view.showAuthorize &&
        !needsForm &&
        !oauthSetupServer &&
        !readOnly &&
        threadId &&
        canAuthorize ? (
          <NativeActionButton
            label={block.organizationConnectionId && !busy ? t`Reconnect` : view.actionLabel}
            accessibilityLabel={
              block.organizationConnectionId ? t`Reconnect` : t`Connect ${ph({ name: block.name })}`
            }
            fill={false}
            busy={busy}
            disabled={busy || missingName}
            style={{ alignSelf: "center" }}
            onPress={authorize}
          />
        ) : !view.showAuthorize ? (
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
      {view.showAuthorize && showAccountActions && !readOnly && threadId ? (
        <View style={styles.tokenForm}>
          {canEdit ? (
            <NativeActionButton
              fill={false}
              prominence="secondary"
              disabled={busy}
              label={t`Edit OAuth client`}
              onPress={() => connect.run({ endpoint, credential: "", editClient: true })}
            />
          ) : null}
          {adding ? (
            <TextInput
              accessibilityLabel={t`Account name`}
              placeholder={t`Account name`}
              maxLength={60}
              value={accountName ?? ""}
              editable={!busy}
              onChangeText={setAccountName}
              placeholderTextColor={native.tertiaryLabel}
              style={[styles.tokenInput, { borderColor: tokens.border, color: tokens.foreground }]}
            />
          ) : null}
          {!accountId ? (
            <NativeActionButton
              fill={false}
              prominence="secondary"
              disabled={busy}
              label={accountName === null ? t`Add another` : t`Cancel`}
              onPress={toggleAccount}
            />
          ) : null}
        </View>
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
      {view.showAuthorize &&
      needsForm &&
      !oauthSetupServer &&
      !readOnly &&
      threadId &&
      canAuthorize ? (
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
              placeholder={preset?.credentialHelpUrl ? t`Personal access token` : t`Bearer token`}
              placeholderTextColor={native.tertiaryLabel}
              style={[styles.tokenInput, { borderColor: tokens.border, color: tokens.foreground }]}
            />
          ) : null}
          {preset?.connectHint ? (
            <Text style={{ color: tokens.mutedForeground, ...typeScale.caption }}>
              {preset.connectHint}
            </Text>
          ) : null}
          <View style={styles.tokenActions}>
            {needsToken && preset?.credentialHelpUrl ? (
              <NativeActionButton
                fill={false}
                prominence="secondary"
                label={t`Create a personal access token`}
                onPress={() => {
                  const helpUrl = preset.credentialHelpUrl;
                  if (helpUrl) void openExternalUrl(helpUrl);
                }}
              />
            ) : (
              <View />
            )}
            <NativeActionButton
              label={busy ? t`Connecting…` : t`Connect`}
              accessibilityLabel={t`Connect ${ph({ name: block.name })}`}
              fill={false}
              busy={busy}
              disabled={busy || !canSubmit}
              onPress={authorize}
            />
          </View>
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
