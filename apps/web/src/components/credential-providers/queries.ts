import type {
  CredentialProviderConnection,
  CredentialProvidersStatus,
  LoginBotStatus,
  ProviderLogin,
  SettingsScope,
} from "@rakazo/contracts";
import { PROVIDER_UNREACHABLE } from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";

/**
 * The provider reads, keyed under the space's own keys so they never cross a sign-in or Space.
 * They call the client inside the query, so a screen whose client lacks these procedures shows
 * nothing instead of failing.
 */
function useProviderQueries() {
  const base = useSpaceQueries().key();
  const rpc = useSpaceRpc();
  const root = [...base, "credential-providers"] as const;
  return {
    root,
    status: queryOptions({
      queryKey: [...root, "status"],
      queryFn: (): Promise<CredentialProvidersStatus> => rpc.credentialProviders.status(),
    }),
    logins: (scope: SettingsScope) =>
      queryOptions({
        queryKey: [...root, "logins", scope],
        queryFn: (): Promise<ProviderLogin[]> => rpc.credentialProviders.logins({ scope }),
      }),
    loginBot: (botId: string) =>
      queryOptions({
        queryKey: [...root, "login-bot", botId],
        queryFn: (): Promise<LoginBotStatus> => rpc.credentialProviders.loginBot({ botId }),
      }),
  };
}

/** The person's credential providers; `available` is false where the deployment names none. */
export function useCredentialProviders() {
  return useQuery(useProviderQueries().status);
}

/** The vault's logins that fill from a provider, read only where providers are available. */
export function useProviderLogins(scope: SettingsScope) {
  const available = useCredentialProviders().data?.available === true;
  return useQuery({ ...useProviderQueries().logins(scope), enabled: available });
}

/** Whether a bot is a login bot now. */
export function useLoginBot(botId: string, enabled: boolean) {
  return useQuery({ ...useProviderQueries().loginBot(botId), enabled });
}

/** Keeps the cached providers, logins and login bots in step with what a change returned. */
export function useProviderCache(scope?: SettingsScope) {
  const keys = useProviderQueries();
  const queryClient = useQueryClient();
  return {
    connection: (next: CredentialProviderConnection) =>
      writeSaved(queryClient, keys.status.queryKey, (prev) =>
        prev
          ? {
              ...prev,
              connections: prev.connections.some((entry) => entry.id === next.id)
                ? prev.connections.map((entry) => (entry.id === next.id ? next : entry))
                : [...prev.connections, next],
            }
          : { available: true, origins: [], connections: [next] },
      ),
    login: async (next: ProviderLogin) => {
      if (!scope) return;
      await writeSaved(queryClient, keys.logins(scope).queryKey, (prev = []) =>
        prev.some((entry) => entry.name === next.name)
          ? prev.map((entry) => (entry.name === next.name ? next : entry))
          : [...prev, next],
      );
    },
    loginBot: (next: LoginBotStatus) =>
      writeSaved(queryClient, keys.loginBot(next.botId).queryKey, () => next),
    /** Every provider read, for a save to name as out of date. */
    root: keys.root,
    reload: () => queryClient.invalidateQueries({ queryKey: keys.root }),
  };
}

/** Whether a sync failed because a paired provider that was never read did not answer. */
export function neverAnswered(
  connection: Pick<CredentialProviderConnection, "paired" | "syncedAt">,
  error: unknown,
): boolean {
  return (
    connection.paired &&
    !connection.syncedAt &&
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === PROVIDER_UNREACHABLE
  );
}

/** A provider item's HTTPS sites, as the origins a login may be saved for. */
export function httpsSites(urls: readonly string[]): string[] {
  const sites = urls.flatMap((url) => {
    if (!URL.canParse(url)) return [];
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? [parsed.origin] : [];
  });
  return [...new Set(sites)];
}
