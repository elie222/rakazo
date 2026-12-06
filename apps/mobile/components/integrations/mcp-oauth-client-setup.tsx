import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import { mcpOAuthIssuerHint } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { NativeActionButton } from "../native/native-action-button";

const COPY_CONFIRMATION_MS = 1500;

/** Copies an MCP OAuth callback URL with brief confirmation state. */
export function useCopyOAuthRedirectUri(redirectUri?: string | null) {
  const [copied, setCopied] = useState(false);
  useTimeout(() => setCopied(false), copied ? COPY_CONFIRMATION_MS : null, copied);

  const copy = () => {
    if (!redirectUri) return;
    void bestEffort(
      "copy mcp oauth redirect uri",
      Clipboard.setStringAsync(redirectUri).then(() => setCopied(true)),
    );
  };

  return { copied, copy };
}

/** Inline OAuth client credential form paired with sign-in inside a plugin card. */
export function McpOAuthClientSetup({
  oauthClientId,
  oauthAuthorizationServer,
  oauthRedirectUri,
  busy,
  onSubmit,
  onCancel,
}: {
  oauthClientId: string | null;
  oauthAuthorizationServer?: string | null;
  oauthRedirectUri?: string | null;
  busy: boolean;
  onSubmit: (input: { clientId: string; clientSecret: string }) => void;
  onCancel?: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createSetupStyles);
  const [clientId, setClientId] = useState(oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const { copied, copy } = useCopyOAuthRedirectUri(oauthRedirectUri);
  const hint = mcpOAuthIssuerHint(oauthAuthorizationServer);
  const secretLabel =
    hint?.requiresClientSecret && !oauthClientId
      ? t`OAuth client secret`
      : t`OAuth client secret (optional)`;

  return (
    <View style={styles.container}>
      {oauthRedirectUri ? (
        <View style={styles.redirectBlock}>
          <Text style={styles.label}>{t`Redirect URI`}</Text>
          <View style={styles.redirectRow}>
            <Text selectable style={styles.uri}>
              {oauthRedirectUri}
            </Text>
            <NativeActionButton
              fill={false}
              prominence="secondary"
              size="compact"
              label={copied ? t`Copied` : t`Copy`}
              accessibilityLabel={copied ? t`Copied Redirect URI` : t`Copy Redirect URI`}
              onPress={copy}
            />
          </View>
        </View>
      ) : null}
      {hint ? (
        <View style={styles.linkRow}>
          <NativeActionButton
            fill={false}
            prominence="secondary"
            size="compact"
            label={t`Create ${ph({ name: hint.name })} OAuth client`}
            onPress={() => void openExternalUrl(hint.helpUrl)}
          />
        </View>
      ) : null}
      <TextInput
        accessibilityLabel={t`OAuth client ID`}
        placeholder={t`OAuth client ID`}
        placeholderTextColor={native.tertiaryLabel}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        style={styles.input}
        value={clientId}
        onChangeText={setClientId}
      />
      <TextInput
        accessibilityLabel={secretLabel}
        placeholder={oauthClientId ? t`Stored encrypted` : secretLabel}
        placeholderTextColor={native.tertiaryLabel}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        editable={!busy}
        style={styles.input}
        value={clientSecret}
        onChangeText={setClientSecret}
      />
      <View style={styles.actions}>
        <NativeActionButton
          busy={busy}
          disabled={busy || !clientId.trim()}
          fill={false}
          label={t`Save and sign in`}
          prominence="primary"
          onPress={() => onSubmit({ clientId, clientSecret })}
        />
        {onCancel ? (
          <NativeActionButton
            disabled={busy}
            fill={false}
            label={t`Cancel`}
            prominence="secondary"
            onPress={onCancel}
          />
        ) : null}
      </View>
    </View>
  );
}

function createSetupStyles() {
  return StyleSheet.create({
    container: {
      gap: 10,
      marginTop: 4,
      paddingTop: 10,
      paddingLeft: 27,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: native.separator,
    },
    redirectBlock: { gap: 4 },
    redirectRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    label: { color: native.secondaryLabel, fontSize: 13 },
    uri: { flex: 1, color: native.label, fontSize: 13 },
    linkRow: { flexDirection: "row", alignItems: "center" },
    input: {
      minHeight: 44,
      borderRadius: 10,
      backgroundColor: native.fillPressed,
      color: native.label,
      paddingHorizontal: 12,
      fontSize: 15,
    },
    actions: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 8,
    },
  });
}
