import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { McpOAuthClientSummary } from "@rakazo/contracts";
import { mcpOAuthIssuerHint } from "@rakazo/core";
import { useRouter } from "expo-router";
import { native } from "../../lib/native/native";
import { openExternalUrl } from "../../lib/platform/open-url";
import { NativeSymbol } from "../native/native-symbol";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";
import { useCopyConfirmation } from "./mcp-oauth-client-setup";

type McpOAuthClientDraft = {
  oauthClientRefId: string | null;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthParams: string;
  saveOAuthClient: boolean;
  oauthClientName: string;
};

/** A saved client picked in a draft and then deleted elsewhere leaves the custom fields to fill
 * in. An unread list, as from an API without saved clients, keeps the pick. */
export function liveSavedClientRef(
  refId: string | null,
  savedClients: McpOAuthClientSummary[] | undefined,
): string | null {
  return refId && savedClients && !savedClients.some((client) => client.id === refId)
    ? null
    : refId;
}

/** The OAuth client a server or account signs in with: a saved one, or one typed in. */
export function McpOAuthClientGroup({
  draft,
  edit,
  busy,
  personal,
  savedClients,
  redirectUri,
  authorizationServer,
}: {
  draft: McpOAuthClientDraft;
  edit: (patch: Partial<McpOAuthClientDraft>) => void;
  busy: boolean;
  personal: boolean;
  /** Unread, as from an API without saved OAuth clients, offers none and none to save. */
  savedClients: McpOAuthClientSummary[] | undefined;
  /** The callback URL the server reports; an older API reports none. */
  redirectUri?: string;
  authorizationServer?: string | null;
}) {
  const router = useRouter();
  const { t } = useLingui();
  const [copiedRedirect, copy] = useCopyConfirmation();
  const issuerHint = mcpOAuthIssuerHint(authorizationServer);
  // compat-shim(after v0.20.0): an older API lists no saved clients, so none is offered or saved.
  const saved = personal ? savedClients : undefined;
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
      {issuerHint?.helpUrl ? (
        <SettingsRow
          key="issuer-help"
          accessibilityRole="link"
          title={t`Create ${ph({ name: issuerHint.name })} OAuth client`}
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
      {saved?.length ? (
        <MenuPicker
          key="saved-client"
          label={t`Saved OAuth client`}
          disabled={busy}
          value={draft.oauthClientRefId ?? ""}
          choices={[
            { key: "", label: t`Custom` },
            ...saved.map((client) => ({ key: client.id, label: client.name })),
          ]}
          onChange={(key) =>
            edit({
              oauthClientRefId: key || null,
              saveOAuthClient: false,
              oauthClientName: "",
            })
          }
        />
      ) : null}
      {draft.oauthClientRefId ? null : (
        <>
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
          {saved && draft.oauthClientId.trim() ? (
            <SettingsSwitch
              key="save-oauth-client"
              label={t`Save for other servers`}
              disabled={busy}
              value={draft.saveOAuthClient}
              onChange={(saveOAuthClient) => edit({ saveOAuthClient })}
            />
          ) : null}
          {saved && draft.oauthClientId.trim() && draft.saveOAuthClient ? (
            <SettingsInputRow
              key="oauth-client-name"
              accessibilityLabel={t`Credential name`}
              placeholder={t`Credential name`}
              editable={!busy}
              maxLength={120}
              value={draft.oauthClientName}
              onChangeText={(oauthClientName) => edit({ oauthClientName })}
            />
          ) : null}
        </>
      )}
      {saved?.length ? (
        <SettingsRow
          key="manage-saved-clients"
          title={t`Saved OAuth clients`}
          value={String(saved.length)}
          chevron="right"
          disabled={busy}
          onPress={() => router.push("/mcp-oauth-clients")}
        />
      ) : null}
    </SettingsGroup>
  );
}
