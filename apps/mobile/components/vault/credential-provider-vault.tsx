import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type {
  BotSecretMetadata,
  CredentialProviderConnection,
  CredentialProvidersStatus,
  ProviderLogin,
} from "@rakazo/contracts";
import { CREDENTIAL_PROVIDER_LIMIT } from "@rakazo/contracts";
import { useFocusEffect, useIsFocused } from "expo-router";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";
import type { rpc as apiRpc } from "../../lib/api/api";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { syncedText } from "../../lib/vault/credential-providers";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

// The sheets load only once one opens, so a deployment without a provider never loads them.
const sheets = () => import("./credential-provider-sheets");
const ConnectionSheet = lazy(() => sheets().then((m) => ({ default: m.ConnectionSheet })));
const ConnectSheet = lazy(() => sheets().then((m) => ({ default: m.ConnectSheet })));
const ProviderLoginSheet = lazy(() => sheets().then((m) => ({ default: m.ProviderLoginSheet })));
const NewProviderLoginSheet = lazy(() =>
  sheets().then((m) => ({ default: m.NewProviderLoginSheet })),
);

type Rpc = typeof apiRpc;
type Scope = "account" | "space";
type MenuAction = { id: string; title: string };
type HeaderMenuItem = {
  type: "action";
  label: string;
  icon: { type: "sfSymbol"; name: never };
  onPress: () => void;
};

const MENU_PREFIX = "provider-login:";

/**
 * Settings → Vault's credential provider parts: the providers the person connected (in the
 * account's vault), logins from them in New, and their own sheet for an opened provider login
 * (no Show, no values to edit). Everything stays hidden where the deployment names no provider.
 */
export function useCredentialProviderVault({
  rpc,
  scope,
  onChanged,
}: {
  rpc: Rpc;
  scope: Scope;
  /** The vault list changed: a login was added, renamed or removed. */
  onChanged: () => void;
}) {
  const { t } = useLingui();
  // Undefined while it is read; null where the deployment names no provider for this person.
  const [status, setStatus] = useState<CredentialProvidersStatus | null>();
  const [logins, setLogins] = useState<ProviderLogin[] | "loading" | "failed">("loading");
  const [opened, setOpened] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const reads = useRef(0);

  const load = useCallback(() => {
    const read = ++reads.current;
    const current = () => read === reads.current;
    // A server or screen without these procedures shows nothing of them; provider logins are
    // read only where providers are available.
    void rpc("credentialProviders/status")
      .then((next) => (next?.available ? next : null))
      .catch(() => null)
      .then((next) => {
        if (!current()) return;
        setStatus(next);
        if (!next) {
          setLogins([]);
          return;
        }
        setLogins("loading");
        return rpc("credentialProviders/logins", { scope }).then(
          (found) => {
            if (current()) setLogins(Array.isArray(found) ? found : []);
          },
          () => {
            if (current()) setLogins("failed");
          },
        );
      });
  }, [rpc, scope]);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );
  useSpaceChanges("vault", load, useIsFocused());

  const label = useCallback(
    (connectionId: string) =>
      status?.connections.find((connection) => connection.id === connectionId)?.label,
    [status],
  );
  const known = Array.isArray(logins) ? logins : [];
  const sources = useMemo(
    () =>
      status ? status.connections.filter((entry) => entry.allowed && entry.paired) : ([] as const),
    [status],
  );
  const menuActions: MenuAction[] = useMemo(
    () =>
      sources.map((connection) => ({
        id: `${MENU_PREFIX}${connection.id}`,
        title: t`Login from ${ph({ label: connection.label })}`,
      })),
    [sources, t],
  );
  const headerMenuItems: HeaderMenuItem[] = useMemo(
    () =>
      menuActions.map((action) => ({
        type: "action" as const,
        label: action.title,
        icon: { type: "sfSymbol" as const, name: "key" as never },
        onPress: () => setAdding(action.id.slice(MENU_PREFIX.length)),
      })),
    [menuActions],
  );
  const openedLogin = known.find((login) => login.name === opened);
  const changed = () => {
    load();
    onChanged();
  };

  return {
    menuActions,
    headerMenuItems,
    /** Handles a New menu choice that is a login from a provider. */
    pick(id: string): boolean {
      if (!id.startsWith(MENU_PREFIX)) return false;
      setAdding(id.slice(MENU_PREFIX.length));
      return true;
    },
    /**
     * Opens a provider login's own sheet; false for any other item. Where providers are
     * available, a login opens nothing until the provider logins are read, so a provider login
     * never reaches the ordinary sheet with Show; a failed read says so and offers to retry.
     */
    open(item: BotSecretMetadata): boolean {
      if (item.auth?.type !== "login" || status === null) return false;
      if (status === undefined || logins === "loading") return true;
      if (logins === "failed") {
        Alert.alert(t`Something went wrong. Try again.`, undefined, [
          { text: t`Cancel`, style: "cancel" },
          { text: t`Retry`, onPress: load },
        ]);
        return true;
      }
      if (!logins.some((login) => login.name === item.name)) return false;
      setOpened(item.name);
      return true;
    },
    /** The provider a login fills from, shown at the end of its row in the list. */
    source(name: string): string | undefined {
      const login = known.find((entry) => entry.name === name);
      return login && label(login.connectionId);
    },
    view: (
      <>
        {scope === "account" && status ? (
          <ProvidersGroup rpc={rpc} status={status} onStatus={setStatus} reload={load} />
        ) : null}
        <Suspense fallback={null}>
          {openedLogin ? (
            <ProviderLoginSheet
              rpc={rpc}
              scope={scope}
              login={openedLogin}
              providerLabel={label(openedLogin.connectionId)}
              onClose={() => setOpened(null)}
              onSaved={(saved) => {
                setLogins((current) =>
                  Array.isArray(current)
                    ? current.map((entry) => (entry.name === saved.name ? saved : entry))
                    : current,
                );
                onChanged();
              }}
              onRemoved={() => {
                setOpened(null);
                changed();
              }}
            />
          ) : null}
          {adding ? (
            <NewProviderLoginSheet
              rpc={rpc}
              scope={scope}
              connection={status?.connections.find((entry) => entry.id === adding)}
              onConnection={(next) =>
                setStatus((current) =>
                  current
                    ? {
                        ...current,
                        connections: current.connections.map((entry) =>
                          entry.id === next.id ? next : entry,
                        ),
                      }
                    : current,
                )
              }
              onClose={() => setAdding(null)}
              onSaved={() => {
                setAdding(null);
                changed();
              }}
            />
          ) : null}
        </Suspense>
      </>
    ),
  };
}

/** Vault → Credential providers: each connection opens its own sheet; Connect adds one. */
function ProvidersGroup({
  rpc,
  status,
  onStatus,
  reload,
}: {
  rpc: Rpc;
  status: CredentialProvidersStatus;
  onStatus: (next: CredentialProvidersStatus) => void;
  reload: () => void;
}) {
  const { t } = useLingui();
  const [opened, setOpened] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const connection = status.connections.find((entry) => entry.id === opened);
  const replace = (next: CredentialProviderConnection) =>
    onStatus({
      ...status,
      connections: status.connections.some((entry) => entry.id === next.id)
        ? status.connections.map((entry) => (entry.id === next.id ? next : entry))
        : [...status.connections, next],
    });
  return (
    <>
      <SettingsGroup label={t`Credential providers`}>
        {status.connections.map((entry) => (
          <SettingsRow
            key={entry.id}
            accessibilityRole="button"
            title={entry.label}
            detail={syncedText(entry)}
            chevron="right"
            onPress={() => setOpened(entry.id)}
          />
        ))}
        {status.connections.length < CREDENTIAL_PROVIDER_LIMIT ? (
          <SettingsRow
            key="connect"
            accessibilityRole="button"
            tinted
            title={t`Connect`}
            onPress={() => setConnecting(true)}
          />
        ) : null}
      </SettingsGroup>
      <Suspense fallback={null}>
        {connection ? (
          <ConnectionSheet
            rpc={rpc}
            connection={connection}
            onChange={replace}
            onClose={() => setOpened(null)}
            onDisconnected={() => {
              setOpened(null);
              reload();
            }}
            reload={reload}
          />
        ) : null}
        {connecting ? (
          <ConnectSheet
            rpc={rpc}
            origins={status.origins}
            onClose={() => setConnecting(false)}
            onConnected={(next) => {
              replace(next);
              setConnecting(false);
            }}
          />
        ) : null}
      </Suspense>
    </>
  );
}
