import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { McpServer, McpSourcePreset } from "@rakazo/contracts";
import { mcpServerConnection } from "@rakazo/contracts";
import { directMcpConnection, requiresMcpAccessReview } from "@rakazo/core";
import { useRouter } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { ConnectionStatus } from "./connected-apps";
import { createIntegrationsStyles, LOGO_SIZE } from "./integrations-styles";
import { PluginIcon } from "./plugin-icon";

/** A built-in service: one that signs in from its row, or one that opens the source form. */
export function PresetRow({
  preset,
  added,
  servers,
  signingIn,
  disabled,
  onSignIn,
  onOpenForm,
}: {
  preset: McpSourcePreset;
  /** Already added through the source form. */
  added: boolean;
  /** Undefined when the saved servers could not be read, so whether it is added is unknown. */
  servers: readonly McpServer[] | undefined;
  signingIn: boolean;
  disabled: boolean;
  onSignIn: () => void;
  onOpenForm: () => void;
}) {
  const router = useRouter();
  const styles = useThemedStyles(createIntegrationsStyles);
  const { t } = useLingui();
  const about = (
    <>
      <PluginIcon name={preset.name} logo={preset.logo} site={preset.site} size={LOGO_SIZE} />
      <View style={styles.grow}>
        <Text numberOfLines={1} style={styles.title}>
          {preset.name}
        </Text>
        {preset.description ? (
          <Text numberOfLines={1} style={styles.secondary}>
            {preset.description}
          </Text>
        ) : null}
      </View>
    </>
  );
  const addedLabel = <Text style={styles.secondary}>{t`Added`}</Text>;
  if (!preset.directSignIn)
    return (
      <View style={styles.row}>
        {about}
        {added ? (
          addedLabel
        ) : (
          <NativeActionButton
            fill={false}
            label={t`Connect`}
            accessibilityLabel={t`Connect ${ph({ name: preset.name })}`}
            onPress={onOpenForm}
            prominence="secondary"
          />
        )}
      </View>
    );
  if (!servers) return <View style={styles.row}>{about}</View>;

  const { state, server } = directMcpConnection(preset, servers);
  const manage = () => {
    if (server) router.push({ pathname: "/mcp-server", params: { id: server.id } });
  };
  // Only who manages an organization's server can sign in to it.
  const readOnly = server?.manageable === false && state !== "added";
  return (
    // The button sits beside the row's own, not inside it, so VoiceOver reaches both.
    <View testID="direct-preset" style={styles.row}>
      {server ? (
        <Pressable
          accessibilityRole="button"
          onPress={manage}
          style={({ pressed }) => [styles.rowLink, pressed && styles.dimmed]}
        >
          {about}
          {state === "added" ? addedLabel : null}
          {readOnly ? <ConnectionStatus state={mcpServerConnection(server)} /> : null}
        </Pressable>
      ) : (
        about
      )}
      {state === "added" || readOnly ? null : (
        <NativeActionButton
          fill={false}
          label={state === "reconnect" ? t`Reconnect` : t`Add`}
          accessibilityLabel={
            state === "reconnect" ? undefined : t`Add ${ph({ name: preset.name })}`
          }
          busy={signingIn}
          disabled={disabled}
          onPress={server && requiresMcpAccessReview(server) ? manage : onSignIn}
          prominence="secondary"
        />
      )}
    </View>
  );
}
