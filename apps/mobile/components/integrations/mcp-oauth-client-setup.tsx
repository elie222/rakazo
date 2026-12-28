import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useOAuthClientSignIn, useTimeout } from "@rakazo/chat-ui/hooks";
import type { McpServer, RpcInput } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_GUIDE_URL, mcpOAuthIssuerHint } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { typeScale } from "@rakazo/ui-tokens";
import type { QueryKey } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { signInToMcpServer } from "../../lib/integrations/mcp-oauth";
import { native, useThemedStyles } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { useSave } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { RowMenu } from "../ui/row-menu";
import { connectionInputStyle } from "./integrations-styles";

const COPY_CONFIRMATION_MS = 1500;

/** Inline setup form for a plugin MCP server whose authorization server requires a pre-registered client. */
export function McpOAuthClientSetup({
  server,
  botId,
  card,
  authorizationServer,
  stale,
  onDone,
  onCancel,
}: {
  server: McpServer;
  botId?: string;
  card?: RpcInput<"mcp/oauth/begin">["card"];
  authorizationServer?: string | null;
  stale: readonly QueryKey[];
  onDone: () => void;
  onCancel?: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const { saveClient, cancelSignIn, storedClientId } = useOAuthClientSignIn(server, card);
  const [clientId, setClientId] = useState(server.oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [copied, copy] = useCopyConfirmation();

  const hint = mcpOAuthIssuerHint(authorizationServer ?? server.oauthAuthorizationServer);
  // Only the API knows the web origin its callback is served from; an older one leaves it out.
  const redirectUri = server.oauthRedirectUri;
  const trimmedId = clientId.trim();
  const keepsStoredSecret = Boolean(storedClientId && trimmedId === storedClientId);
  const missingSecret = Boolean(hint?.requiresClientSecret && !clientSecret && !keepsStoredSecret);

  const saveAndSignIn = useSave({
    sensitive: true,
    save: async (input: { clientId: string; clientSecret: string }, send) => {
      const result = await saveClient(input, {
        update: (edit) => send("mcp/servers/update", edit),
        signIn: (signal) =>
          signInToMcpServer(send, server.id, server.endpoint ?? undefined, signal, botId, card),
      });
      if (result === "authorization_not_requested") {
        throw new Error(t`This server did not request browser authorization.`);
      }
      return result;
    },
    stale,
    // A dismissed browser leaves the form open to try again.
    onSaved: (result) => {
      if (result !== "cancelled") onDone();
    },
  });

  const canSubmit = Boolean(trimmedId) && !missingSecret && !saveAndSignIn.pending;
  const secretLabel = hint?.requiresClientSecret ? t`Client secret` : t`Client secret (optional)`;

  const links = [
    ...(hint?.personalHelpUrl
      ? [{ id: "personal", title: t`Personal client`, url: hint.personalHelpUrl }]
      : []),
    ...(hint
      ? [
          {
            id: "create",
            title: hint.personalHelpUrl
              ? t`Multi-account client`
              : t`Create ${ph({ name: hint.name })} OAuth client`,
            url: hint.helpUrl,
          },
        ]
      : []),
    { id: "guide", title: t`Setup guide`, url: MCP_OAUTH_CLIENT_GUIDE_URL },
  ];

  return (
    <View style={styles.container}>
      {redirectUri ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? t`Copied` : t`Copy redirect URI`}
          onPress={() => copy(redirectUri)}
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
            color={native.secondaryLabel}
            size={18}
          />
        </Pressable>
      ) : null}

      {hint ? (
        <RowMenu
          actions={links}
          onAction={(id) => {
            const link = links.find((item) => item.id === id);
            if (link) void openExternalUrl(link.url);
          }}
        >
          <View accessible accessibilityRole="button" style={styles.helpLink}>
            <Text style={styles.linkText}>{t`Create ${ph({ name: hint.name })} OAuth client`}</Text>
            <NativeSymbol
              android="chevron-down"
              ios="chevron.down"
              size={14}
              color={native.label}
            />
          </View>
        </RowMenu>
      ) : (
        <Pressable
          accessibilityRole="link"
          onPress={() => void openExternalUrl(MCP_OAUTH_CLIENT_GUIDE_URL)}
          style={styles.helpLink}
        >
          <Text style={styles.linkText}>{t`Setup guide`}</Text>
          <NativeSymbol
            android="open-outline"
            ios="arrow.up.right"
            size={14}
            color={native.label}
          />
        </Pressable>
      )}

      <TextInput
        accessibilityLabel={t`Client ID`}
        placeholder={t`Client ID`}
        placeholderTextColor={native.secondaryLabel}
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
        placeholderTextColor={native.secondaryLabel}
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
          fill
          label={saveAndSignIn.pending ? t`Connecting…` : t`Save and sign in`}
          onPress={() => saveAndSignIn.run({ clientId: trimmedId, clientSecret })}
          prominence="primary"
        />
        {onCancel || saveAndSignIn.pending ? (
          <NativeActionButton
            fill
            label={!saveAndSignIn.pending && card && server.accountOfId ? t`Close` : t`Cancel`}
            onPress={() => {
              if (saveAndSignIn.pending) cancelSignIn();
              else onCancel?.();
            }}
            prominence="secondary"
          />
        ) : null}
      </View>
    </View>
  );
}

/** Copies text; `copied` stays true for a moment after each copy. */
export function useCopyConfirmation(): [boolean, (value: string) => void] {
  // A new object restarts the confirmation.
  const [copied, setCopied] = useState<object | null>(null);
  useTimeout(() => setCopied(null), copied ? COPY_CONFIRMATION_MS : null, copied);
  const copy = (value: string) =>
    void bestEffort(
      "copy text",
      Clipboard.setStringAsync(value).then(() => setCopied({})),
    );
  return [Boolean(copied), copy];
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
      minHeight: 44,
    },
    grow: { flex: 1, minWidth: 0, gap: 2 },
    label: { color: native.secondaryLabel, ...typeScale.secondary },
    uri: { color: native.label, ...typeScale.secondary },
    helpLink: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44 },
    linkText: { color: native.label, ...typeScale.secondary, fontWeight: "500", flexShrink: 1 },
    input: connectionInputStyle(tokens),
    actions: { gap: 8, marginTop: 8 },
    error: { color: tokens.destructive, ...typeScale.secondary },
  });
}
