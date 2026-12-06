import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { McpServer } from "@rakazo/contracts";
import { mcpOAuthIssuerHint, remoteMcpServerEdit, remoteMcpServerUpdate } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { QueryKey } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { signInToMcpServer } from "../../lib/integrations/mcp-oauth";
import { native, useThemedStyles } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { useSave } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";

const COPY_CONFIRMATION_MS = 1500;

/** Inline setup form for a plugin MCP server whose authorization server requires a pre-registered client. */
export function McpOAuthClientSetup({
  server,
  authorizationServer,
  stale,
  onDone,
  onCancel,
}: {
  server: McpServer;
  authorizationServer?: string | null;
  stale: readonly QueryKey[];
  onDone: () => void;
  onCancel?: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const [clientId, setClientId] = useState(server.oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [copied, setCopied] = useState<object | null>(null);
  useTimeout(() => setCopied(null), copied ? COPY_CONFIRMATION_MS : null, copied);

  const hint = mcpOAuthIssuerHint(authorizationServer ?? server.oauthAuthorizationServer);
  const redirectUri =
    server.oauthRedirectUri ?? new URL("/mcp/oauth/callback", currentApiBase()).toString();
  const trimmedId = clientId.trim();
  const keepsStoredSecret = Boolean(server.oauthClientId && trimmedId === server.oauthClientId);
  const missingSecret = Boolean(hint?.requiresClientSecret && !clientSecret && !keepsStoredSecret);

  const saveAndSignIn = useSave({
    save: async (
      input: { clientId: string; clientSecret: string; defaultAuthorizationParams?: string },
      send,
    ) => {
      const edit = remoteMcpServerEdit(server);
      const keepsStored = Boolean(server.oauthClientId && input.clientId === server.oauthClientId);
      const config = remoteMcpServerUpdate(server, {
        ...edit,
        oauthClientId: input.clientId,
        oauthClientSecret: input.clientSecret,
        oauthParams:
          input.defaultAuthorizationParams && !keepsStored ? input.defaultAuthorizationParams : "",
      });
      if (config && config.oauthClient !== undefined) {
        await send("mcp/servers/update", { id: server.id, config });
      }
      await signInToMcpServer(send, server.id);
    },
    stale,
    onSaved: onDone,
  });

  const canSubmit = Boolean(trimmedId) && !missingSecret && !saveAndSignIn.pending;
  const secretLabel = hint?.requiresClientSecret ? t`Client secret` : t`Client secret (optional)`;

  function copyRedirectUri() {
    void bestEffort(
      "copy redirect URI",
      Clipboard.setStringAsync(redirectUri).then(() => {
        setCopied({});
      }),
    );
  }

  return (
    <View style={styles.container}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={copied ? t`Copied` : t`Copy redirect URI`}
        onPress={copyRedirectUri}
        style={styles.redirectRow}
      >
        <View style={styles.grow}>
          <Text style={styles.label}>{t`Redirect URI`}</Text>
          <Text selectable style={styles.uri}>
            {redirectUri}
          </Text>
        </View>
        <NativeSymbol
          ios={copied ? "checkmark" : "doc.on.doc"}
          android={copied ? "checkmark" : "copy-outline"}
          color={native.tertiaryLabel}
          size={15}
        />
      </Pressable>

      {hint?.helpUrl ? (
        <Pressable
          accessibilityRole="link"
          hitSlop={8}
          onPress={() => void openExternalUrl(hint.helpUrl)}
          style={styles.helpLink}
        >
          <Text style={styles.linkText}>{t`Create ${ph({ name: hint.name })} OAuth client`}</Text>
          <NativeSymbol
            android="open-outline"
            color={mobileTokens().link}
            ios="arrow.up.right"
            size={12}
          />
        </Pressable>
      ) : null}

      <TextInput
        accessibilityLabel={t`Client ID`}
        placeholder={t`Client ID`}
        placeholderTextColor={native.tertiaryLabel}
        editable={!saveAndSignIn.pending}
        autoCapitalize="none"
        autoCorrect={false}
        value={clientId}
        onChangeText={(value) => {
          saveAndSignIn.reset();
          setClientId(value);
        }}
        style={styles.input}
      />

      <TextInput
        accessibilityLabel={secretLabel}
        placeholder={keepsStoredSecret ? t`Stored encrypted` : secretLabel}
        placeholderTextColor={native.tertiaryLabel}
        editable={!saveAndSignIn.pending}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        value={clientSecret}
        onChangeText={(value) => {
          saveAndSignIn.reset();
          setClientSecret(value);
        }}
        style={styles.input}
      />

      {saveAndSignIn.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {errorText(saveAndSignIn.error, t`Could not sign in`)}
        </Text>
      ) : null}

      <View style={styles.actions}>
        <NativeActionButton
          busy={saveAndSignIn.pending}
          disabled={!canSubmit}
          fill={false}
          label={saveAndSignIn.pending ? t`Connecting…` : t`Save and sign in`}
          onPress={() =>
            saveAndSignIn.run({
              clientId: trimmedId,
              clientSecret,
              defaultAuthorizationParams: hint?.defaultAuthorizationParams,
            })
          }
          prominence="primary"
        />
        {onCancel ? (
          <NativeActionButton
            disabled={saveAndSignIn.pending}
            fill={false}
            label={t`Cancel`}
            onPress={onCancel}
            prominence="secondary"
          />
        ) : null}
      </View>
    </View>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    container: {
      gap: 10,
      paddingTop: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: native.separator,
    },
    redirectRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 10,
      backgroundColor: native.groupedCell,
    },
    grow: { flex: 1, minWidth: 0, gap: 2 },
    label: { color: native.secondaryLabel, fontSize: 12, fontWeight: "500" },
    uri: { color: native.label, fontSize: 13 },
    helpLink: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start" },
    linkText: { color: tokens.link, fontSize: 14 },
    input: {
      color: native.label,
      fontSize: 15,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 10,
      backgroundColor: native.groupedCell,
    },
    actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
    error: { color: tokens.destructive, fontSize: 13 },
  });
}
