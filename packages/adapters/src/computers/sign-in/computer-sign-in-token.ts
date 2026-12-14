import type { SecretStore } from "@autobots/adapter-kit";
import type { PrismaClient } from "@autobots/db";
import { runAsSystem } from "@autobots/db";
import { advisoryLock } from "../../locks/advisory-lock.js";
import { REFRESH_REQUEST_TIMEOUT_MS, withRefreshLock } from "../../locks/refresh-lock.js";
import { holdSecretNotifications } from "../../secrets/secret-store-factory.js";
import { computerProviderDescriptor } from "../computer-provider-registry.js";
import type { StoredComputerSettings } from "../sandbox/configured-sandbox.js";
import { parseStoredComputerSettings } from "../sandbox/configured-sandbox.js";
import type { ComputerGrant, ComputerSignInClient } from "./computer-sign-in.js";
import { ComputerSignInEndedError, refreshComputerGrant } from "./computer-sign-in.js";

/** Refresh this long before the token expires, so a call never starts with one about to lapse. */
const REFRESH_SKEW_MS = 2 * 60_000;

type Deps = {
  prisma: Pick<PrismaClient, "$transaction">;
  secrets: Pick<SecretStore, "load" | "put">;
  client: ComputerSignInClient | undefined;
};

function fresh(grant: ComputerGrant, now = Date.now()): boolean {
  return grant.expiresAt === undefined || grant.expiresAt - REFRESH_SKEW_MS > now;
}

/**
 * A current access token for an account's signed-in connection. Providers rotate refresh
 * tokens and may end the sign-in when an old one is used again, so a refresh runs once across
 * every process: under a database lock, against the stored copy, saving the new tokens before
 * the lock is released.
 */
export function computerSignInToken(
  deps: Deps,
  settings: StoredComputerSettings & { secretId: string; grant: ComputerGrant },
): () => Promise<string> {
  const { secretId } = settings;
  const displayName = computerProviderDescriptor(settings.provider).displayName;
  let grant = settings.grant;
  let refreshing: Promise<ComputerGrant> | undefined;
  const refresh = async () => {
    const outcome = await holdSecretNotifications(() =>
      runAsSystem("refresh an account's computer sign-in", () =>
        withRefreshLock(
          deps.prisma,
          (tx) => advisoryLock(tx, "computer-sign-in", secretId),
          async (tx) => {
            const row = await tx.secret.findUnique({
              where: { id: secretId },
              select: { ciphertext: true, userId: true },
            });
            // Disconnected meanwhile: never spend its old token.
            if (!row) return "ended";
            const stored = parseStoredComputerSettings(
              await deps.secrets.load(row.ciphertext, secretId),
            );
            const current = stored?.grant;
            if (!stored || !current?.refreshToken) return "ended";
            // Another process refreshed it while this one waited for the lock.
            if (fresh(current)) return current;
            if (!deps.client) throw new Error(`${displayName} sign-in is no longer configured`);
            const next = await refreshComputerGrant(
              deps.client,
              current.refreshToken,
              AbortSignal.timeout(REFRESH_REQUEST_TIMEOUT_MS),
            );
            // An ended sign-in keeps its row, so Settings can say to sign in again.
            const saved: ComputerGrant =
              next === "invalid_grant" ? { accessToken: "", expiresAt: 0 } : next;
            const written = await deps.secrets.put(
              JSON.stringify({ provider: stored.provider, values: stored.values, grant: saved }),
              {
                operationId: "computer-sign-in",
                traceId: "computer-sign-in-refresh",
                spaceId: "",
                userId: row.userId ?? "",
                signal: new AbortController().signal,
              },
              { recordId: secretId },
            );
            await tx.secret.update({
              where: { id: secretId },
              data: { ciphertext: written.ciphertext },
            });
            return next === "invalid_grant" ? "ended" : next;
          },
        ),
      ),
    );
    if (outcome === "ended") throw new ComputerSignInEndedError(displayName);
    return outcome;
  };
  return async () => {
    if (fresh(grant)) return grant.accessToken;
    refreshing ??= refresh().finally(() => {
      refreshing = undefined;
    });
    grant = await refreshing;
    return grant.accessToken;
  };
}
