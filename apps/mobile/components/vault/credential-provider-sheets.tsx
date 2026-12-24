import { ph } from "@lingui/core/macro";
import {
  useProviderConnectDraft,
  useProviderGrant,
  useProviderLoginDraft,
} from "@rakazo/chat-ui/settings";
/**
 * The sheets of Settings → Vault's credential providers. They load only once one opens, so a
 * deployment without a provider never loads them.
 */

import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type {
  CredentialProviderConnection,
  CredentialProvidersStatus,
  ProviderConnectInput,
  ProviderGrant,
  ProviderLogin,
  ProviderSharing,
} from "@rakazo/contracts";
import { isIdentityConfirmationRequired, neverAnswered } from "@rakazo/contracts";
import { siteHost } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native, useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import { accountRpcQuery, targetRpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { syncedText } from "../../lib/vault/credential-providers";
import { FormModalSheet } from "../native/form-modal-sheet";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { SettingsGroup, SettingsInputRow, SettingsRow } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";
import { useIdentityConfirmation } from "./confirm-identity";

// A large vault can take 25 seconds to read before the server mirrors its logins.
const catalogRequest = { timeoutMs: 60_000 };

/** The reads a provider change makes out of date. */
const statusKey = () => accountRpcQuery("credentialProviders/status").queryKey;
const loginsKey = (target: SettingsTarget) =>
  targetRpcQuery(target, "credentialProviders/logins", { scope: target.scope }).queryKey;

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
    save: async (kind: "pair" | "refresh" | "disconnect" | ProviderGrant, send) => {
      if (typeof kind === "object")
        await withIdentityConfirmation(() =>
          send("credentialProviders/sync", { connectionId, grant: kind }, catalogRequest),
        );
      if (kind === "refresh")
        await send("credentialProviders/sync", { connectionId }, catalogRequest);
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
      connection.tokenAuth
        ? t`Bots will no longer be able to use logins from this vault. Remember to revoke the token in your password manager.`
        : t`Its logins stop filling. Also run your provider's unpair command.`,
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
    <FormModalSheet
      title={connection.label}
      subtitle={syncedText(connection)}
      onClose={onClose}
      contentContainerStyle={styles.content}
      leading={<NativeActionButton label={t`Done`} onPress={onClose} prominence="plain" />}
      trailing={
        connection.allowed &&
        connection.paired &&
        !connection.tokenAuth &&
        !(connection.sharing && "selected" in connection.sharing) ? (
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
        ) : null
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
      {connection.allowed && connection.paired && connection.sharing ? (
        <SharedCollection
          sharing={connection.sharing}
          busy={busy}
          onShare={(grant) => action.run(grant)}
        />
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
    </FormModalSheet>
  );
}

function SharedCollection({
  sharing,
  busy,
  onShare,
}: {
  sharing: ProviderSharing;
  busy: boolean;
  onShare: (grant: ProviderGrant) => void;
}) {
  const { t } = useLingui();
  const roster = useScreenQuery(accountRpcQuery("vault/bots"));
  const { collectionId, setPicked, access, setAccess, bots, grant, names } = useProviderGrant(
    sharing,
    roster.data,
  );
  if ("selected" in sharing)
    return (
      <SettingsGroup>
        <SettingsRow
          title={sharing.selected.name}
          detail={sharing.bots === "any" ? t`All bots` : names || t`Chosen bots`}
        />
      </SettingsGroup>
    );
  if (!sharing.choices.length)
    return (
      <SettingsGroup>
        <SettingsRow title={t`No collections available`} />
      </SettingsGroup>
    );
  return (
    <SettingsGroup>
      <MenuPicker
        label={t`Collection`}
        placeholder={t`Choose a collection`}
        value={collectionId ?? ""}
        choices={sharing.choices.map(({ id, name }) => ({ key: id, label: name }))}
        disabled={busy}
        onChange={setPicked}
      />
      {bots.length ? (
        <SettingsRow
          title={t`All bots`}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: access.allBots }}
          disabled={busy}
          onPress={() => setAccess({ ...access, allBots: !access.allBots })}
          trailing={
            access.allBots ? <NativeSymbol ios="checkmark" android="checkmark" size={16} /> : null
          }
        />
      ) : (
        <SettingsRow
          title={
            roster.isPending
              ? t`Loading…`
              : roster.error
                ? errorText(roster.error)
                : t`No bots available`
          }
        />
      )}
      {!access.allBots
        ? bots.map((bot) => {
            const checked = access.botIds.includes(bot.id);
            return (
              <SettingsRow
                key={bot.id}
                title={bot.name}
                detail={bot.spaceName}
                accessibilityRole="checkbox"
                accessibilityState={{ checked }}
                disabled={busy}
                onPress={() =>
                  setAccess({
                    allBots: false,
                    botIds: checked
                      ? access.botIds.filter((id) => id !== bot.id)
                      : [...access.botIds, bot.id],
                  })
                }
                trailing={
                  checked ? <NativeSymbol ios="checkmark" android="checkmark" size={16} /> : null
                }
              />
            );
          })
        : null}
      <SettingsRow
        accessibilityRole="button"
        title={t`Share logins`}
        tinted
        disabled={busy || !grant}
        dimmed={busy || !grant}
        onPress={() => grant && onShare(grant)}
      />
    </SettingsGroup>
  );
}

export function ConnectSheet({
  origins,
  tokenProviders,
  onClose,
  onConnected,
}: {
  origins: string[];
  tokenProviders?: CredentialProvidersStatus["tokenProviders"];
  onClose: () => void;
  onConnected: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const { options, choice, pick, tokenAuth, text, setText, input } = useProviderConnectDraft({
    origins,
    tokenProviders,
  });
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const ready = Boolean(input);
  const label = tokenAuth ? t`Service account token` : t`Name`;
  const providerLabel = tokenProviders?.length ? t`Provider` : t`Address`;
  const connecting = useSave({
    target: ACCOUNT_SETTINGS,
    sensitive: true,
    save: (input: ProviderConnectInput, send) =>
      withIdentityConfirmation(() => send("credentialProviders/connect", input, catalogRequest)),
    stale: [statusKey(), loginsKey(ACCOUNT_SETTINGS)],
    onSaved: onConnected,
    closesScreen: true,
  });
  const busy = connecting.pending;
  const error =
    connecting.error && !isIdentityConfirmationRequired(connecting.error)
      ? errorText(connecting.error)
      : null;
  const connect = () => {
    if (input) connecting.run(input);
  };

  return (
    <FormModalSheet
      title={t`Credential providers`}
      onClose={onClose}
      busy={busy}
      contentContainerStyle={styles.content}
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
      <SettingsGroup
        footer={
          tokenAuth
            ? t`Paste a read-only token scoped to a single vault. Bots can sign in with any login in that vault.`
            : undefined
        }
      >
        {options.length > 1 ? (
          <MenuPicker
            key="origin"
            label={providerLabel}
            choices={options.map(({ value, label }) => ({ key: value, label }))}
            value={choice?.value ?? ""}
            onChange={pick}
            disabled={busy}
          />
        ) : (
          <SettingsRow key="origin" title={providerLabel} value={choice?.label} />
        )}
        <SettingsInputRow
          key={tokenAuth ? "token" : "name"}
          accessibilityLabel={label}
          placeholder={label}
          secureTextEntry={tokenAuth}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          autoFocus
          maxLength={tokenAuth ? 8192 : 64}
          editable={!busy}
          value={text}
          onChangeText={setText}
          onSubmitEditing={() => connect()}
        />
      </SettingsGroup>
      {identityDialog}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </FormModalSheet>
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
    <FormModalSheet
      title={login.title}
      subtitle={providerLabel ? t`Login from ${ph({ label: providerLabel })}` : t`Login`}
      onClose={onClose}
      busy={busy}
      contentContainerStyle={styles.content}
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
        ) : null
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
    </FormModalSheet>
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
  const { items, item, sites, chosenSite, setItemId, setSite, title, setTitle, note, setNote } =
    useProviderLoginDraft(connection);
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
    save: (connectionId: string, send) =>
      send("credentialProviders/sync", { connectionId }, catalogRequest),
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
    <FormModalSheet
      title={t`Login`}
      subtitle={connection ? t`Login from ${ph({ label: connection.label })}` : undefined}
      onClose={onClose}
      busy={busy}
      contentContainerStyle={styles.content}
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
    </FormModalSheet>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    content: { paddingHorizontal: 20, paddingBottom: 40, gap: 24 },
    empty: { color: native.secondaryLabel, fontSize: 15, textAlign: "center" },
    error: { color: tokens.destructive, fontSize: 13 },
    more: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  });
}
