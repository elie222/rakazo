import type { MenuAction } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { canonicalPiProviderId, modelConnectionNames } from "@rakazo/contracts";
import { daysUntilSignInExpiry, modelMark } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { Alert, Platform } from "react-native";
import { useConfirmModelDisconnect } from "../../lib/models/model-disconnect";
import { renameLabel } from "../../lib/models/rename-label";
import { useMobileTokens } from "../../lib/native/native";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { ModelMarkIcon } from "./model-mark";
import { RowMenu } from "./model-role-settings";

/** Every connection the account has, with the actions that act on one of them. */
export function ModelProviders({
  catalog,
  credentials,
  onManage,
  onAdd,
  onRename,
  onDisconnect,
}: {
  catalog: ModelCatalogEntry[];
  credentials: ModelCredential[];
  onManage: (credential: ModelCredential) => void;
  onAdd: () => void;
  onRename: (credential: ModelCredential, label: string) => void;
  onDisconnect: (credential: ModelCredential) => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const confirmModelDisconnect = useConfirmModelDisconnect();
  const catalogEntry = (credential: ModelCredential) =>
    catalog.find(
      (entry) =>
        canonicalPiProviderId(entry.provider) === canonicalPiProviderId(credential.provider),
    );
  const rows = credentials
    .map((credential) => {
      const entry = catalogEntry(credential);
      const { providerName: provider, connectionName: name } = modelConnectionNames(
        localizeModelEntry(entry ?? { provider: credential.provider }),
        credential,
        credentials,
      );
      const expiryDetail = (expiresAt: string) => {
        const days = daysUntilSignInExpiry(expiresAt);
        if (days <= 0) return t`Ends today`;
        if (days === 1) return t`Ends tomorrow`;
        return t`Ends in ${ph({ days })} days`;
      };
      return {
        credential,
        name,
        detail: credential.reconnectRequired
          ? t`Sign in again`
          : credential.signInExpiresAt
            ? expiryDetail(credential.signInExpiresAt)
            : name.startsWith(provider)
              ? undefined
              : provider,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));

  function act(credential: ModelCredential, name: string, id: string) {
    if (id === "manage") onManage(credential);
    else if (id === "rename")
      // Alert.prompt, which renames, exists only on iOS.
      Alert.prompt(
        t`Rename`,
        undefined,
        [
          { text: t`Cancel`, style: "cancel" },
          {
            text: t`Save`,
            onPress: (value?: string) => {
              const label = renameLabel(value);
              if (label && label !== credential.label) onRename(credential, label);
            },
          },
        ],
        "plain-text",
        credential.label,
      );
    else if (id === "disconnect")
      void confirmModelDisconnect(name, credential, () => onDisconnect(credential));
  }

  return (
    <SettingsGroup accessibilityLabel={t`Providers`} label={t`Providers`}>
      {rows.map(({ credential, name, detail }) => {
        const actions: MenuAction[] = [
          ...(Platform.OS === "ios"
            ? [{ id: "rename", title: t`Rename`, image: "pencil" as const }]
            : []),
          ...(credential.authKind !== "oauth"
            ? [{ id: "manage", title: t`Replace API key`, image: "key" as const }]
            : credential.reconnectRequired || credential.signInExpiresAt
              ? [{ id: "manage", title: t`Sign in again`, image: "arrow.clockwise" as const }]
              : []),
          {
            id: "disconnect",
            title: t`Disconnect`,
            image: "minus.circle",
            attributes: { destructive: true },
          },
        ];
        return (
          <RowMenu
            key={credential.id}
            title={name}
            actions={actions}
            onAction={(id) => act(credential, name, id)}
          >
            <SettingsRow
              accessibilityRole="button"
              leading={
                <ModelMarkIcon
                  mark={modelMark({
                    provider: credential.provider,
                    providerName: credential.endpointName,
                  })}
                  size={18}
                  color={tokens.foreground}
                />
              }
              title={name}
              detail={detail}
              chevron="right"
              onPress={() => onManage(credential)}
              accessibilityActions={actions.map((action) => ({
                name: action.id ?? action.title,
                label: action.title,
              }))}
              onAccessibilityAction={({ nativeEvent }) =>
                act(credential, name, nativeEvent.actionName)
              }
            />
          </RowMenu>
        );
      })}
      <SettingsRow key="add" title={t`Add provider`} tinted onPress={onAdd} />
    </SettingsGroup>
  );
}
