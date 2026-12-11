import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { McpSourcePreset } from "@rakazo/contracts";
import type { ConnectionOwnerChoice } from "@rakazo/core";
import { BUILD_A_PLUGIN_DOCS_URL } from "@rakazo/core";
import { Text, TextInput, View } from "react-native";
import { native, useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import type { ScreenHeaderMenuProps } from "../../lib/navigation/screen-header";
import { openExternalUrl } from "../../lib/platform/open-url";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { MenuPicker } from "../ui/menu-picker";
import { ConnectionOwnerPicker } from "./connection-owner-picker";
import { createIntegrationsStyles, LOGO_SIZE } from "./integrations-styles";
import { PluginIcon } from "./plugin-icon";

export type SourceAuth = "none" | "bearer" | "header" | "oauth";
export type SourceKind = "mcp" | "api" | "graphql";
export type SourceOwner = ConnectionOwnerChoice;
export type AddCustomOption = {
  id: string;
  label: string;
  kind: "github" | SourceKind;
  preset?: McpSourcePreset;
};

export function AddCustomMenu({ label, items, onSelect }: ScreenHeaderMenuProps) {
  const styles = useThemedStyles(createIntegrationsStyles);
  const scheme = useResolvedAppearance();
  return (
    <MenuView
      colorScheme={scheme}
      title={label}
      actions={items.map((item) => ({ id: item.id, title: item.label }))}
      onPressAction={({ nativeEvent }) => onSelect(nativeEvent.event)}
    >
      {/* A plain view: on Android the menu opens from its own Pressable, which a
          nested Pressable would take the touch from. */}
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        style={styles.addCustom}
      >
        <NativeSymbol ios="plus" android="add" size={20} />
      </View>
    </MenuView>
  );
}

/** Adding a plugin from GitHub or a custom MCP, OpenAPI, or GraphQL source. */
export function AddCustomForm({
  adding,
  gitUrl,
  setGitUrl,
  onPreviewGit,
  sourceError,
  sourceKind,
  sourcePreset,
  name,
  setName,
  url,
  setUrl,
  sourceAuth,
  setSourceAuth,
  authHeader,
  setAuthHeader,
  credential,
  setCredential,
  organizationName,
  owner,
  setOwner,
  busy,
  onAdd,
  onClose,
}: {
  adding: "github" | "source";
  gitUrl: string;
  setGitUrl: (next: string) => void;
  onPreviewGit: () => void;
  sourceError: string | null;
  sourceKind: SourceKind | null;
  sourcePreset: McpSourcePreset | null;
  name: string;
  setName: (next: string) => void;
  url: string;
  setUrl: (next: string) => void;
  sourceAuth: SourceAuth;
  setSourceAuth: (next: SourceAuth) => void;
  authHeader: string;
  setAuthHeader: (next: string) => void;
  credential: string;
  setCredential: (next: string) => void;
  /** Set when the member may add this server for their organization too. */
  organizationName: string | null;
  owner: SourceOwner;
  setOwner: (next: SourceOwner) => void;
  busy: boolean;
  onAdd: () => void;
  onClose: () => void;
}) {
  const styles = useThemedStyles(createIntegrationsStyles);
  const { t } = useLingui();
  return (
    <View style={styles.catalogStack}>
      <NativeActionButton fill={false} label={t`Back`} onPress={onClose} prominence="secondary" />
      {adding === "github" ? (
        <View testID="plugin-git-import" style={styles.card}>
          <TextInput
            value={gitUrl}
            onChangeText={setGitUrl}
            accessibilityLabel={t`Plugin GitHub URL`}
            placeholder="https://github.com/owner/plugin"
            placeholderTextColor={native.tertiaryLabel}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            maxLength={2048}
            style={styles.input}
          />
          <Text style={styles.explanation}>
            {t`Public GitHub repository or subfolder with a plugin.json (Agent Plugins, Claude, or Cursor) or SKILL.md files.`}
          </Text>
          <NativeActionButton
            fill={false}
            label={t`Plugin format`}
            prominence="secondary"
            onPress={() => void openExternalUrl(BUILD_A_PLUGIN_DOCS_URL)}
          />
          <NativeActionButton
            disabled={!gitUrl.trim()}
            label={t`Preview`}
            onPress={onPreviewGit}
            prominence="secondary"
          />
        </View>
      ) : null}
      {sourceError ? <Text style={styles.error}>{sourceError}</Text> : null}
      {adding === "source" && sourceKind ? (
        <View style={styles.card}>
          {sourcePreset ? (
            <>
              <View style={styles.rowLink}>
                <PluginIcon
                  name={sourcePreset.name}
                  logo={sourcePreset.logo}
                  site={sourcePreset.site}
                  size={LOGO_SIZE}
                />
                <View style={styles.grow}>
                  <Text style={styles.title}>{t`Connect ${ph({ name: sourcePreset.name })}`}</Text>
                  {sourcePreset.url ? (
                    <Text numberOfLines={1} style={styles.secondary}>
                      {sourcePreset.url}
                    </Text>
                  ) : null}
                </View>
              </View>
              {sourcePreset.description ? (
                <Text style={styles.explanation}>{sourcePreset.description}</Text>
              ) : null}
            </>
          ) : (
            <Text style={styles.title}>
              {sourceKind === "mcp"
                ? t`Remote MCP server`
                : sourceKind === "graphql"
                  ? t`GraphQL endpoint`
                  : t`OpenAPI JSON`}
            </Text>
          )}
          {!sourcePreset?.featured ? (
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder={t`Display name`}
              placeholderTextColor={native.tertiaryLabel}
              style={styles.input}
            />
          ) : null}
          {!sourcePreset?.url ? (
            <>
              <TextInput
                value={url}
                onChangeText={setUrl}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={
                  sourcePreset?.urlPlaceholder ??
                  (sourceKind === "mcp"
                    ? t`https://example.com/mcp`
                    : sourceKind === "graphql"
                      ? t`https://example.com/graphql`
                      : t`https://example.com/openapi.json`)
                }
                placeholderTextColor={native.tertiaryLabel}
                style={styles.input}
              />
              {sourcePreset?.connectHint ? (
                <Text style={styles.secondary}>{sourcePreset.connectHint}</Text>
              ) : null}
            </>
          ) : null}
          {organizationName ? (
            <ConnectionOwnerPicker
              organizationName={organizationName}
              value={owner}
              onChange={setOwner}
            />
          ) : null}
          {!sourcePreset ? (
            <MenuPicker
              label={t`Authentication`}
              plain
              value={sourceAuth}
              choices={[
                { key: "none", label: t`No auth` },
                { key: "bearer", label: t`Bearer` },
                { key: "header", label: t`API key` },
                ...(sourceKind === "mcp" ? [{ key: "oauth", label: t`OAuth` }] : []),
              ]}
              onChange={(key) => setSourceAuth(key as SourceAuth)}
            />
          ) : null}
          {sourceAuth === "header" ? (
            <TextInput
              value={authHeader}
              onChangeText={setAuthHeader}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={t`API key header name`}
              placeholder="x-api-key"
              placeholderTextColor={native.tertiaryLabel}
              style={styles.input}
            />
          ) : null}
          {sourceAuth === "bearer" || sourceAuth === "header" ? (
            <TextInput
              value={credential}
              onChangeText={setCredential}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={
                sourcePreset?.credentialHelpUrl
                  ? t`Personal access token`
                  : sourceAuth === "header"
                    ? t`API key`
                    : t`Bearer token`
              }
              placeholderTextColor={native.tertiaryLabel}
              style={styles.input}
            />
          ) : null}
          {sourcePreset?.credentialHelpUrl ? (
            <NativeActionButton
              fill={false}
              label={t`Create a personal access token`}
              prominence="secondary"
              onPress={() => {
                const helpUrl = sourcePreset.credentialHelpUrl;
                if (helpUrl) void openExternalUrl(helpUrl);
              }}
            />
          ) : null}
          <View style={styles.accountActions}>
            <NativeActionButton
              busy={busy}
              label={
                sourcePreset?.featured && sourceAuth === "oauth"
                  ? t`Save and sign in`
                  : t`Verify and add`
              }
              onPress={onAdd}
              prominence="secondary"
            />
            <NativeActionButton label={t`Cancel`} onPress={onClose} prominence="secondary" />
          </View>
        </View>
      ) : null}
    </View>
  );
}
