import { useLingui } from "@lingui/react/macro";
import type { McpOAuthClientSummary } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

type McpOAuthClientDraft = {
  oauthClientRefId: string | null;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthParams: string;
  saveOAuthClient: boolean;
  oauthClientName: string;
};

/** The OAuth client a server or account signs in with: a saved one, or one typed in. */
export function McpOAuthClientGroup({
  draft,
  edit,
  busy,
  personal,
  savedClients,
}: {
  draft: McpOAuthClientDraft;
  edit: (patch: Partial<McpOAuthClientDraft>) => void;
  busy: boolean;
  personal: boolean;
  savedClients: McpOAuthClientSummary[];
}) {
  const router = useRouter();
  const { t } = useLingui();
  return (
    <SettingsGroup label={t`OAuth client`}>
      {personal && savedClients.length > 0 ? (
        <MenuPicker
          key="saved-client"
          label={t`Saved OAuth client`}
          disabled={busy}
          value={draft.oauthClientRefId ?? ""}
          choices={[
            { key: "", label: t`Custom` },
            ...savedClients.map((client) => ({ key: client.id, label: client.name })),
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
          {personal && draft.oauthClientId.trim() ? (
            <SettingsSwitch
              key="save-oauth-client"
              label={t`Save for other servers`}
              disabled={busy}
              value={draft.saveOAuthClient}
              onChange={(saveOAuthClient) => edit({ saveOAuthClient })}
            />
          ) : null}
          {personal && draft.oauthClientId.trim() && draft.saveOAuthClient ? (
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
      {personal && savedClients.length > 0 ? (
        <SettingsRow
          key="manage-saved-clients"
          title={t`Saved OAuth clients`}
          value={String(savedClients.length)}
          chevron="right"
          disabled={busy}
          onPress={() => router.push("/mcp-oauth-clients")}
        />
      ) : null}
    </SettingsGroup>
  );
}
