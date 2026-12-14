import { ph } from "@lingui/core/macro";

/**
 * The sheets of Settings → Vault's credential providers. They load only once one opens, so a
 * deployment without a provider never loads them.
 */

import type { CredentialProviderConnection, ProviderLogin } from "@autobots/contracts";
import { isIdentityConfirmationRequired, itemHttpsSites, neverAnswered } from "@autobots/contracts";
import { siteHost } from "@autobots/core";
import { bestEffort } from "@autobots/logging/best-effort";
import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import * as Clipboard from "expo-clipboard";
import type { ReactNode } from "react";
import { useState } from "react";
import { Alert, Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native, useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import { accountRpcQuery, targetRpcQuery, useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { syncedText } from "../../lib/vault/credential-providers";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { SettingsGroup, SettingsInputRow, SettingsRow } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";
import { useIdentityConfirmation } from "./confirm-identity";

/** The reads a provider change makes out of date. */
const statusKey = () => accountRpcQuery("credentialProviders/status").queryKey;
const loginsKey = (target: SettingsTarget) =>
  targetRpcQuery(target, "credentialProviders/logins", { scope: target.scope }).queryKey;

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
  connection,
  onClose,
  onChanged,
  onDisconnected,
}: {
  connection: CredentialProviderConnection;
  onClose: () => void;
  /** The vault list changed: a refresh or disconnect added or removed provider logins. */
  onChanged: () => void;
  onDisconnected: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const colorScheme = useResolvedAppearance();
  const connectionId = connection.id;

  // The string lives only in the native alerts that show it, never in this screen's state.
  const showPairing = (pairing: string) => {
    const hint = t`Paste this into your provider's pairing command. It won't be shown again.`;
    Alert.alert(connection.label, `${pairing}\n\n${hint}`, [
      {
        text: t`Copy`,
        onPress: () => {
          void bestEffort("copy pairing string", Clipboard.setStringAsync(pairing));
          // A copy stays only until the person says they pasted it.
          Alert.alert(
            connection.label,
            `${hint}\n\n${t`Done clears what you copied from the clipboard.`}`,
            [
              {
                text: t`Done`,
                onPress: () =>
                  void bestEffort("clear pairing string", Clipboard.setStringAsync("")),
              },
            ],
          );
        },
      },
      { text: t`Done`, style: "cancel" },
    ]);
  };

  const action = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (kind: "pair" | "refresh" | "disconnect", send) => {
      if (kind === "refresh") await send("credentialProviders/sync", { connectionId });
      if (kind === "disconnect") await send("credentialProviders/disconnect", { connectionId });
      if (kind !== "pair") return null;
      const { pairing } = await withIdentityConfirmation(() =>
        send("credentialProviders/createPairing", { connectionId }),
      );
      return pairing;
    },
    stale: [statusKey(), loginsKey(ACCOUNT_SETTINGS)],
    onSaved: (pairing, kind) => {
      if (pairing) showPairing(pairing);
      if (kind !== "pair") onChanged();
      if (kind === "disconnect") onDisconnected();
    },
  });
  const busy = action.pending;
  // Dismissing the confirmation prompt is the person's choice, not a failure.
  const error =
    !action.error || isIdentityConfirmationRequired(action.error)
      ? null
      : action.input === "refresh" && neverAnswered(connection, action.error)
        ? t`Your provider hasn't paired yet. Run the pairing command, then try again.`
        : errorText(action.error);
  const pair = () => action.run("pair");
  const refresh = () => action.run("refresh");

  const disconnect = () =>
    Alert.alert(
      t`Disconnect ${ph({ name: connection.label })}?`,
      t`Its logins stop filling. Also run your provider's unpair command.`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Disconnect`,
          style: "destructive",
          onPress: () => action.run("disconnect"),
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
  origins,
  onClose,
  onConnected,
}: {
  origins: string[];
  onClose: () => void;
  onConnected: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const [name, setName] = useState("");
  const [origin, setOrigin] = useState(origins[0] ?? "");
  const ready = name.trim().length > 0 && origin.length > 0;
  const connecting = useSave({
    target: ACCOUNT_SETTINGS,
    save: (input: { label: string; origin: string }, send) =>
      send("credentialProviders/connect", input),
    stale: [statusKey()],
    onSaved: onConnected,
    closesScreen: true,
  });
  const busy = connecting.pending;
  const error = connecting.error ? errorText(connecting.error) : null;
  const connect = () => {
    if (ready) connecting.run({ label: name.trim(), origin });
  };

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
          onPress={() => connect()}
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
          onSubmitEditing={() => connect()}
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
  target,
  login,
  providerLabel,
  onClose,
  onSaved,
}: {
  target: SettingsTarget;
  login: ProviderLogin;
  providerLabel: string | undefined;
  onClose: () => void;
  /** It was renamed or removed. */
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const [title, setTitle] = useState(login.title);
  const [note, setNote] = useState(login.note);
  const edited = title.trim() !== login.title || note.trim() !== login.note;
  const { scope } = target;
  const editing = useSave({
    target,
    save: (change: { title: string; note: string }, send) =>
      send("credentialProviders/saveLogin", { scope, name: login.name, ...change }),
    stale: [loginsKey(target)],
    onSaved,
    closesScreen: true,
  });
  const removing = useSave({
    target,
    save: (_, send) => send("vault/remove", { scope, name: login.name }),
    stale: [loginsKey(target)],
    onSaved,
    closesScreen: true,
  });
  const busy = editing.pending || removing.pending;
  const error = editing.error
    ? errorText(editing.error, t`Could not save`)
    : removing.error
      ? errorText(removing.error, t`Could not remove the item`)
      : null;

  const remove = () =>
    Alert.alert(t`Remove ${ph({ name: login.title })}?`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Remove`,
        style: "destructive",
        onPress: () => {
          editing.reset();
          removing.run();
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
            onPress={() => {
              removing.reset();
              editing.run({ title: title.trim(), note: note.trim() });
            }}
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
    </Sheet>
  );
}

export function NewProviderLoginSheet({
  target,
  connection,
  onClose,
  onSaved,
}: {
  target: SettingsTarget;
  connection: CredentialProviderConnection | undefined;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const items = (connection?.items ?? []).filter((item) => itemHttpsSites(item.urls).length > 0);
  const [itemId, setItemId] = useState("");
  const item = items.find((entry) => entry.id === itemId) ?? items[0];
  const sites = item ? itemHttpsSites(item.urls) : [];
  const [site, setSite] = useState("");
  const chosenSite = sites.includes(site) ? site : sites[0];
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const ready = Boolean(connection && item && chosenSite);
  const creating = useSave({
    target,
    save: (
      input: { connectionId: string; itemId: string; site: string; title: string; note: string },
      send,
    ) =>
      send("credentialProviders/saveLogin", {
        scope: target.scope,
        connectionId: input.connectionId,
        itemId: input.itemId,
        site: input.site,
        title: input.title,
        ...(input.note ? { note: input.note } : {}),
      }),
    stale: [loginsKey(target)],
    onSaved,
    closesScreen: true,
  });
  const refreshing = useSave({
    target,
    save: (connectionId: string, send) => send("credentialProviders/sync", { connectionId }),
    stale: [statusKey()],
  });
  const busy = creating.pending || refreshing.pending;
  const error = creating.error
    ? errorText(creating.error, t`Could not save`)
    : refreshing.error
      ? connection && neverAnswered(connection, refreshing.error)
        ? t`Your provider hasn't paired yet. Run the pairing command, then try again.`
        : errorText(refreshing.error)
      : null;

  const save = () => {
    if (!connection || !item || !chosenSite) return;
    refreshing.reset();
    creating.run({
      connectionId: connection.id,
      itemId: item.id,
      site: chosenSite,
      // An empty name saves the item's title, as the field shows.
      title: title.trim() || item.title.slice(0, 120),
      note: note.trim(),
    });
  };

  const refresh = () => {
    if (!connection) return;
    creating.reset();
    refreshing.run(connection.id);
  };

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
          onPress={() => save()}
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
              onPress={refresh}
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
