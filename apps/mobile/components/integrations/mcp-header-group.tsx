import { useLingui } from "@lingui/react/macro";
import { SettingsGroup, SettingsInputRow } from "../settings/settings-group";

type McpHeaderDraft = { headerName: string; headerValue: string };

/** The header a remote server or account sends, e.g. its API key. */
export function McpHeaderGroup({
  draft,
  edit,
  busy,
  stored,
  namePlaceholder,
}: {
  draft: McpHeaderDraft;
  edit: (patch: Partial<McpHeaderDraft>) => void;
  busy: boolean;
  /** A value is saved already, so a typed one replaces it. */
  stored: boolean;
  namePlaceholder?: string;
}) {
  const { t } = useLingui();
  return (
    <SettingsGroup label={t`Header`}>
      <SettingsInputRow
        key="header-name"
        accessibilityLabel={t`Header name`}
        placeholder={namePlaceholder ?? t`Header name`}
        editable={!busy}
        autoCapitalize="none"
        autoCorrect={false}
        value={draft.headerName}
        onChangeText={(headerName) => edit({ headerName })}
      />
      <SettingsInputRow
        key="header-value"
        accessibilityLabel={t`Header value`}
        placeholder={stored ? t`New header value` : t`Header value`}
        editable={!busy}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        value={draft.headerValue}
        onChangeText={(headerValue) => edit({ headerValue })}
      />
    </SettingsGroup>
  );
}
