import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { MCP_OAUTH_CLIENT_GUIDE_URL, mcpOAuthIssuerHint } from "@rakazo/core";
import { native } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { NativeSymbol } from "../native/native-symbol";
import { SettingsGroup, SettingsInputRow, SettingsRow } from "../settings/settings-group";
import { useCopyConfirmation } from "./mcp-oauth-client-setup";

type McpOAuthClientDraft = {
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthParams: string;
};

/** The OAuth client a server or account signs in with. */
export function McpOAuthClientGroup({
  draft,
  edit,
  busy,
  redirectUri,
  authorizationServer,
}: {
  draft: McpOAuthClientDraft;
  edit: (patch: Partial<McpOAuthClientDraft>) => void;
  busy: boolean;
  /** The callback URL the server reports; an older API reports none. */
  redirectUri?: string;
  authorizationServer?: string | null;
}) {
  const { t } = useLingui();
  const [copiedRedirect, copy] = useCopyConfirmation();
  const issuerHint = mcpOAuthIssuerHint(authorizationServer);
  return (
    <SettingsGroup label={t`OAuth client`}>
      {redirectUri ? (
        <SettingsRow
          key="redirect-uri"
          accessibilityRole="button"
          accessibilityLabel={copiedRedirect ? t`Copied` : t`Copy redirect URI`}
          title={t`Redirect URI`}
          detail={redirectUri}
          trailing={
            <NativeSymbol
              ios={copiedRedirect ? "checkmark" : "doc.on.doc"}
              android={copiedRedirect ? "checkmark" : "copy-outline"}
              color={native.tertiaryLabel}
              size={15}
            />
          }
          onPress={() => copy(redirectUri)}
        />
      ) : null}
      {issuerHint?.personalHelpUrl ? (
        <SettingsRow
          key="issuer-personal-help"
          accessibilityRole="link"
          title={t`Create ${ph({ name: issuerHint.name })} OAuth client (personal)`}
          tinted
          trailing={
            <NativeSymbol
              ios="arrow.up.right"
              android="open-outline"
              color={native.tertiaryLabel}
              size={15}
            />
          }
          onPress={() => void openExternalUrl(issuerHint.personalHelpUrl!)}
        />
      ) : null}
      {issuerHint?.helpUrl ? (
        <SettingsRow
          key="issuer-help"
          accessibilityRole="link"
          title={
            issuerHint.personalHelpUrl
              ? t`Multi-account client`
              : t`Create ${ph({ name: issuerHint.name })} OAuth client`
          }
          tinted
          trailing={
            <NativeSymbol
              ios="arrow.up.right"
              android="open-outline"
              color={native.tertiaryLabel}
              size={15}
            />
          }
          onPress={() => void openExternalUrl(issuerHint.helpUrl)}
        />
      ) : null}
      <SettingsRow
        key="client-guide"
        accessibilityRole="link"
        title={t`Setup guide`}
        tinted
        trailing={
          <NativeSymbol
            ios="arrow.up.right"
            android="open-outline"
            color={native.tertiaryLabel}
            size={15}
          />
        }
        onPress={() => void openExternalUrl(MCP_OAUTH_CLIENT_GUIDE_URL)}
      />
      <SettingsInputRow
        key="client-id"
        accessibilityLabel={t`OAuth client ID (optional)`}
        placeholder={t`OAuth client ID (optional)`}
        editable={!busy}
        autoCapitalize="none"
        autoCorrect={false}
        value={draft.oauthClientId}
        onChangeText={(oauthClientId) => edit({ oauthClientId })}
      />
      {draft.oauthClientId.trim() ? (
        <SettingsInputRow
          key="client-secret"
          accessibilityLabel={t`OAuth client secret (optional)`}
          placeholder={t`OAuth client secret (optional)`}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          value={draft.oauthClientSecret}
          onChangeText={(oauthClientSecret) => edit({ oauthClientSecret })}
        />
      ) : null}
      {draft.oauthClientId.trim() ? (
        <SettingsInputRow
          key="scope"
          accessibilityLabel={t`Scopes (optional)`}
          placeholder={t`Scopes (optional)`}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          value={draft.oauthScope}
          onChangeText={(oauthScope) => edit({ oauthScope })}
        />
      ) : null}
      {draft.oauthClientId.trim() ? (
        <SettingsInputRow
          key="params"
          accessibilityLabel={t`Authorization parameters (optional)`}
          placeholder={t`Authorization parameters (optional)`}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          value={draft.oauthParams}
          onChangeText={(oauthParams) => edit({ oauthParams })}
        />
      ) : null}
    </SettingsGroup>
  );
}
