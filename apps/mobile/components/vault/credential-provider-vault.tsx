import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BotSecretMetadata, CredentialProvidersStatus } from "@rakazo/contracts";
import { CREDENTIAL_PROVIDER_LIMIT, providerLoginSources } from "@rakazo/contracts";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { Alert } from "react-native";
import { accountRpcQuery, targetRpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import type { SettingsTarget } from "../../lib/query/settings-target";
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
  target,
  onChanged,
}: {
  target: SettingsTarget;
  /** The vault list changed: a login was added, renamed or removed. */
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const scope = target.scope;
  // A server without these procedures answers 404 and shows nothing of them; provider logins are
  // read only where providers are available.
  const statusRead = useScreenQuery(accountRpcQuery("credentialProviders/status"));
  const statusFailed =
    !statusRead.data &&
    statusRead.isError &&
    (statusRead.error as { status?: number }).status !== 404;
  // Undefined until it is known; null where the deployment names no provider for this person.
  const status: CredentialProvidersStatus | null | undefined = statusRead.data?.available
    ? statusRead.data
    : statusRead.isPending || statusFailed
      ? undefined
      : null;
  const loginsRead = useScreenQuery(
    targetRpcQuery(target, "credentialProviders/logins", { scope }),
    { enabled: Boolean(status) },
  );
  const logins = loginsRead.isError ? "failed" : (loginsRead.data ?? "loading");
  const [opened, setOpened] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);

  const label = useCallback(
    (connectionId: string) =>
      status?.connections.find((connection) => connection.id === connectionId)?.label,
    [status],
  );
  const known = Array.isArray(logins) ? logins : [];
  const sources = useMemo(
    () => (status ? providerLoginSources(status.connections, scope) : ([] as const)),
    [status, scope],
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
      if (statusFailed || logins === "failed") {
        const failed = statusFailed ? statusRead : loginsRead;
        Alert.alert(t`Something went wrong. Try again.`, undefined, [
          { text: t`Cancel`, style: "cancel" },
          { text: t`Retry`, onPress: () => void failed.refetch() },
        ]);
        return true;
      }
      if (status === undefined || logins === "loading") return true;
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
          <ProvidersGroup status={status} onChanged={onChanged} />
        ) : null}
        <Suspense fallback={null}>
          {openedLogin ? (
            <ProviderLoginSheet
              target={target}
              login={openedLogin}
              providerLabel={label(openedLogin.connectionId)}
              onClose={() => setOpened(null)}
              onSaved={() => {
                setOpened(null);
                onChanged();
              }}
            />
          ) : null}
          {adding ? (
            <NewProviderLoginSheet
              target={target}
              connection={status?.connections.find((entry) => entry.id === adding)}
              onClose={() => setAdding(null)}
              onSaved={() => {
                setAdding(null);
                onChanged();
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
  status,
  onChanged,
}: {
  status: CredentialProvidersStatus;
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const [opened, setOpened] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const connection = status.connections.find((entry) => entry.id === opened);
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
        {(status.origins.length > 0 || status.tokenProviders?.length) &&
        status.connections.length < CREDENTIAL_PROVIDER_LIMIT ? (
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
            connection={connection}
            onClose={() => setOpened(null)}
            onChanged={onChanged}
            onDisconnected={() => setOpened(null)}
          />
        ) : null}
        {connecting ? (
          <ConnectSheet
            origins={status.origins}
            tokenProviders={status.tokenProviders}
            onClose={() => setConnecting(false)}
            onConnected={() => {
              setConnecting(false);
              onChanged();
            }}
          />
        ) : null}
      </Suspense>
    </>
  );
}
