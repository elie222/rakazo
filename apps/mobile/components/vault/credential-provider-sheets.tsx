import { ph } from "@lingui/core/macro";
/**
 * The sheets of Settings → Vault's credential providers. They load only once one opens, so a
 * deployment without a provider never loads them.
 */

import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { CredentialProviderConnection, ProviderLogin } from "@rakazo/contracts";
import { isIdentityConfirmationRequired } from "@rakazo/contracts";
import { siteHost } from "@rakazo/core";
import * as Clipboard from "expo-clipboard";
import type { ReactNode } from "react";
import { useState } from "react";
import { Alert, Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { rpc as apiRpc } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native, useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import { httpsSites, neverAnswered, syncedText } from "../../lib/vault/credential-providers";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";
import { useIdentityConfirmation } from "./confirm-identity";

type Rpc = typeof apiRpc;
type Scope = "account" | "space";

/** A page sheet with a leading and a trailing header button, like the vault's own sheets. */
function Sheet({
  title,
  subtitle,
  leading,
  trailing,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  leading: ReactNode;
  trailing?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          {
            paddingTop: Platform.OS === "ios" ? 12 : insets.top + 12,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <View style={styles.header}>
          {leading}
          {trailing}
        </View>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View>
            <Text accessibilityRole="header" style={styles.title} numberOfLines={2}>
              {title}
            </Text>
            {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
          </View>
          {children}
        </ScrollView>
      </View>
    </Modal>
  );
}

export function ConnectionSheet({
  rpc,
  connection,
  onChange,
  onClose,
  onDisconnected,
  reload,
}: {
  rpc: Rpc;
  connection: CredentialProviderConnection;
  onChange: (next: CredentialProviderConnection) => void;
  onClose: () => void;
  onDisconnected: () => void;
  reload: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const colorScheme = useResolvedAppearance();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connectionId = connection.id;

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      // Dismissing the confirmation prompt is the person's choice, not a failure.
      if (!isIdentityConfirmationRequired(err)) setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const pair = () =>
    void act(async () => {
      const { pairing } = await withIdentityConfirmation(() =>
        rpc("credentialProviders/createPairing", { connectionId }),
      );
      // The string lives only in the native alerts that show it, never in this screen's state.
      const hint = t`Paste this into your provider's pairing command. It won't be shown again.`;
      Alert.alert(connection.label, `${pairing}\n\n${hint}`, [
        {
          text: t`Copy`,
          onPress: () => {
            void Clipboard.setStringAsync(pairing).catch(() => undefined);
            // A copy stays only until the person says they pasted it.
            Alert.alert(
              connection.label,
              `${hint}\n\n${t`Done clears what you copied from the clipboard.`}`,
              [
                {
                  text: t`Done`,
                  onPress: () => void Clipboard.setStringAsync("").catch(() => undefined),
                },
              ],
            );
          },
        },
        { text: t`Done`, style: "cancel" },
      ]);
      reload();
    });

  const refresh = () =>
    void act(async () => {
      try {
        onChange(await rpc("credentialProviders/sync", { connectionId }));
      } catch (err) {
        if (neverAnswered(connection, err))
          throw new Error(
            t`Your provider hasn't paired yet. Run the pairing command, then try again.`,
          );
        throw err;
      }
    });

  const setStrict = (strict: boolean) =>
    void act(async () => {
      const change = () => rpc("credentialProviders/setStrict", { connectionId, strict });
      onChange(await (strict ? change() : withIdentityConfirmation(change)));
    });

  const disconnect = () =>
    Alert.alert(
      t`Disconnect ${ph({ name: connection.label })}?`,
      t`Its logins stop filling. Also run your provider's unpair command.`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Disconnect`,
          style: "destructive",
          onPress: () =>
            void act(async () => {
              await rpc("credentialProviders/disconnect", { connectionId });
              onDisconnected();
            }),
        },
      ],
    );

  return (
    <Sheet
      title={connection.label}
      subtitle={syncedText(connection)}
      onClose={onClose}
      leading={<NativeActionButton label={t`Done`} onPress={onClose} prominence="plain" />}
      trailing={
        connection.allowed && connection.paired ? (
          // Pairing again is rare, so it waits in a menu once the provider is paired.
          <MenuView
            colorScheme={colorScheme}
            title={connection.label}
            actions={[{ id: "pair", title: t`Pair` }]}
            onPressAction={pair}
          >
            <View
              accessible
              accessibilityRole="button"
              accessibilityLabel={t`More`}
              style={styles.more}
            >
              <NativeSymbol ios="ellipsis.circle" android="ellipsis-horizontal" size={22} />
            </View>
          </MenuView>
        ) : undefined
      }
    >
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {connection.allowed ? (
        <SettingsGroup>
          {connection.paired ? (
            <SettingsRow
              key="refresh"
              accessibilityRole="button"
              tinted
              disabled={busy}
              title={t`Refresh items`}
              onPress={refresh}
            />
          ) : (
            <SettingsRow
              key="pair"
              accessibilityRole="button"
              tinted
              disabled={busy}
              title={t`Pair`}
              onPress={pair}
            />
          )}
        </SettingsGroup>
      ) : null}
      <SettingsGroup>
        <SettingsSwitch
          label={t`Only fill on login bots`}
          value={connection.strict}
          disabled={busy}
          onChange={setStrict}
        />
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow
          key="disconnect"
          accessibilityRole="button"
          destructive
          disabled={busy}
          title={t`Disconnect`}
          onPress={disconnect}
        />
      </SettingsGroup>
      {identityDialog}
    </Sheet>
  );
}

export function ConnectSheet({
  rpc,
  origins,
  onClose,
  onConnected,
}: {
  rpc: Rpc;
  origins: string[];
  onClose: () => void;
  onConnected: (connection: CredentialProviderConnection) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const [name, setName] = useState("");
  const [origin, setOrigin] = useState(origins[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = name.trim().length > 0 && origin.length > 0;

  async function connect() {
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    try {
      onConnected(await rpc("credentialProviders/connect", { label: name.trim(), origin }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      title={t`Credential providers`}
      onClose={onClose}
      leading={
        <NativeActionButton
          disabled={busy}
          label={t`Cancel`}
          onPress={onClose}
          prominence="plain"
        />
      }
      trailing={
        <NativeActionButton
          disabled={!ready}
          busy={busy}
          fill={false}
          label={t`Connect`}
          onPress={() => void connect()}
          prominence={ready ? "primary" : "plain"}
        />
      }
    >
      <SettingsGroup>
        <SettingsInputRow
          key="name"
          accessibilityLabel={t`Name`}
          placeholder={t`Name`}
          autoFocus
          maxLength={64}
          editable={!busy}
          value={name}
          onChangeText={setName}
          onSubmitEditing={() => void connect()}
        />
        {origins.length > 1 ? (
          <MenuPicker
            key="origin"
            label={t`Address`}
            choices={origins.map((entry) => ({ key: entry, label: entry }))}
            value={origin}
            onChange={setOrigin}
          />
        ) : (
          <SettingsRow key="origin" title={t`Address`} value={origin} />
        )}
      </SettingsGroup>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </Sheet>
  );
}

export function ProviderLoginSheet({
  rpc,
  scope,
  login,
  providerLabel,
  onClose,
  onSaved,
  onRemoved,
}: {
  rpc: Rpc;
  scope: Scope;
  login: ProviderLogin;
  providerLabel: string | undefined;
  onClose: () => void;
  onSaved: (login: ProviderLogin) => void;
  onRemoved: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const [title, setTitle] = useState(login.title);
  const [note, setNote] = useState(login.note);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const edited = title.trim() !== login.title || note.trim() !== login.note;

  async function save(change: { title?: string; note?: string; fillWithoutAsking?: boolean }) {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      const request = () =>
        rpc("credentialProviders/saveLogin", { scope, name: login.name, ...change });
      onSaved(await (change.fillWithoutAsking ? withIdentityConfirmation(request) : request()));
      return true;
    } catch (err) {
      if (!isIdentityConfirmationRequired(err)) setError(errorText(err, t`Could not save`));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const remove = () =>
    Alert.alert(t`Remove ${ph({ name: login.title })}?`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Remove`,
        style: "destructive",
        onPress: () => {
          setBusy(true);
          setError(null);
          rpc("vault/remove", { scope, name: login.name })
            .then(onRemoved, (err: unknown) =>
              setError(errorText(err, t`Could not remove the item`)),
            )
            .finally(() => setBusy(false));
        },
      },
    ]);

  return (
    <Sheet
      title={login.title}
      subtitle={providerLabel ? t`Login from ${ph({ label: providerLabel })}` : t`Login`}
      onClose={onClose}
      leading={
        <NativeActionButton
          disabled={busy}
          label={edited ? t`Cancel` : t`Done`}
          onPress={onClose}
          prominence="plain"
        />
      }
      trailing={
        edited ? (
          <NativeActionButton
            disabled={!title.trim()}
            busy={busy}
            fill={false}
            label={t`Save`}
            onPress={() =>
              void save({ title: title.trim(), note: note.trim() }).then(
                (done) => done && onClose(),
              )
            }
            prominence="primary"
          />
        ) : undefined
      }
    >
      <SettingsGroup>
        <SettingsInputRow
          key="title"
          accessibilityLabel={t`Title`}
          placeholder={t`Title`}
          maxLength={120}
          editable={!busy}
          value={title}
          onChangeText={setTitle}
        />
        <SettingsInputRow
          key="note"
          accessibilityLabel={t`When to use`}
          placeholder={t`When to use`}
          maxLength={200}
          editable={!busy}
          value={note}
          onChangeText={setNote}
        />
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow key="site" title={t`Site`} value={siteHost(login.site)} />
        {login.fields.map((field) => (
          <SettingsRow
            key={`field-${field.label}`}
            title={field.label}
            value={field.hidden ? t`Hidden from the bot` : t`Visible to the bot`}
          />
        ))}
      </SettingsGroup>
      <SettingsGroup>
        <SettingsSwitch
          label={t`Fill without asking`}
          detail={t`Login bots only, no approval card`}
          value={login.fillWithoutAsking}
          disabled={busy}
          onChange={(fillWithoutAsking) => void save({ fillWithoutAsking })}
        />
      </SettingsGroup>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      <SettingsGroup>
        <SettingsRow
          key="remove"
          accessibilityRole="button"
          destructive
          disabled={busy}
          title={t`Remove`}
          onPress={remove}
        />
      </SettingsGroup>
      {identityDialog}
    </Sheet>
  );
}

export function NewProviderLoginSheet({
  rpc,
  scope,
  connection,
  onConnection,
  onClose,
  onSaved,
}: {
  rpc: Rpc;
  scope: Scope;
  connection: CredentialProviderConnection | undefined;
  onConnection: (next: CredentialProviderConnection) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const items = (connection?.items ?? []).filter((item) => httpsSites(item.urls).length > 0);
  const [itemId, setItemId] = useState("");
  const item = items.find((entry) => entry.id === itemId) ?? items[0];
  const sites = item ? httpsSites(item.urls) : [];
  const [site, setSite] = useState("");
  const chosenSite = sites.includes(site) ? site : sites[0];
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = Boolean(connection && item && chosenSite);

  async function run(action: () => Promise<void>, fallback?: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run(async () => {
      if (!connection || !item || !chosenSite) return;
      await rpc("credentialProviders/saveLogin", {
        scope,
        connectionId: connection.id,
        itemId: item.id,
        site: chosenSite,
        // An empty name saves the item's title, as the field shows.
        title: title.trim() || item.title.slice(0, 120),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onSaved();
    }, t`Could not save`);

  const refresh = () =>
    run(async () => {
      if (!connection) return;
      try {
        onConnection(await rpc("credentialProviders/sync", { connectionId: connection.id }));
      } catch (err) {
        if (neverAnswered(connection, err))
          throw new Error(
            t`Your provider hasn't paired yet. Run the pairing command, then try again.`,
          );
        throw err;
      }
    });

  return (
    <Sheet
      title={t`Login`}
      subtitle={connection ? t`Login from ${ph({ label: connection.label })}` : undefined}
      onClose={onClose}
      leading={
        <NativeActionButton
          disabled={busy}
          label={t`Cancel`}
          onPress={onClose}
          prominence="plain"
        />
      }
      trailing={
        <NativeActionButton
          disabled={!ready}
          busy={busy}
          fill={false}
          label={t`Save`}
          onPress={() => void save()}
          prominence={ready ? "primary" : "plain"}
        />
      }
    >
      {item ? (
        <>
          <SettingsGroup>
            <MenuPicker
              key="item"
              label={t`Item`}
              choices={items.map((entry) => ({
                key: entry.id,
                label: entry.title,
              }))}
              value={item.id}
              onChange={setItemId}
            />
            <MenuPicker
              key="site"
              label={t`Site`}
              choices={sites.map((entry) => ({ key: entry, label: siteHost(entry) }))}
              value={chosenSite ?? ""}
              onChange={setSite}
            />
          </SettingsGroup>
          <SettingsGroup>
            <SettingsInputRow
              key="title"
              accessibilityLabel={t`Title`}
              placeholder={item.title}
              maxLength={120}
              editable={!busy}
              value={title}
              onChangeText={setTitle}
            />
            <SettingsInputRow
              key="note"
              accessibilityLabel={t`When to use`}
              placeholder={t`When to use`}
              maxLength={200}
              editable={!busy}
              value={note}
              onChangeText={setNote}
            />
          </SettingsGroup>
        </>
      ) : (
        <>
          <Text style={styles.empty}>{t`No items yet.`}</Text>
          <SettingsGroup>
            <SettingsRow
              key="refresh"
              accessibilityRole="button"
              tinted
              disabled={busy || !connection}
              title={t`Refresh items`}
              onPress={() => void refresh()}
            />
          </SettingsGroup>
        </>
      )}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </Sheet>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    sheet: { flex: 1, backgroundColor: native.groupedPage },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: 20,
      paddingBottom: 12,
    },
    content: { paddingHorizontal: 20, paddingBottom: 40, gap: 24 },
    title: { color: native.label, fontSize: 20, fontWeight: "600" },
    subtitle: { color: native.secondaryLabel, fontSize: 15 },
    empty: { color: native.secondaryLabel, fontSize: 15, textAlign: "center" },
    error: { color: tokens.destructive, fontSize: 13 },
    more: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  });
}
