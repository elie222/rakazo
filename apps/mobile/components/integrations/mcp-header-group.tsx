import { useLingui } from "@lingui/react/macro";
import { SettingsGroup, SettingsInputRow } from "../settings/settings-group";

type McpHeaderDraft = {
  queryName: string;
  queryValue: string;
  headerName: string;
  headerValue: string;
};

/** Static API key fields for a remote server or account. */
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
    <>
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
      <SettingsGroup label={t`Query parameter`}>
        <SettingsInputRow
          key="query-name"
          accessibilityLabel={t`Query parameter name`}
          placeholder={t`Parameter name`}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          value={draft.queryName}
          onChangeText={(queryName) => edit({ queryName })}
        />
        <SettingsInputRow
          key="query-value"
          accessibilityLabel={t`Query parameter value`}
          placeholder={t`API key`}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          value={draft.queryValue}
          onChangeText={(queryValue) => edit({ queryValue })}
        />
      </SettingsGroup>
    </>
  );
}
