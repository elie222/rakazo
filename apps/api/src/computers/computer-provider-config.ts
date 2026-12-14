import type { SandboxProvider, SecretStore } from "@autobots/adapter-kit";
import { SecretStoreUnavailableError } from "@autobots/adapter-kit";
import type {
  ComputerGrant,
  ComputerSignInClient,
  ResolveHostname,
  SecretCleanup,
  SecretCleanupDeps,
  StoredComputerSettings,
} from "@autobots/adapters";
import {
  assertSafeWebUrl,
  COMPUTER_PROVIDER_SECRET_KIND,
  cleanUpUnsavedSecret,
  computerProviderDescriptor,
  computerProviderDescriptors,
  computerSettingsForProvider,
  computerSignInUrl,
  DEPLOYMENT_COMPUTER_PROVIDER_RECORD,
  exchangeComputerSignInCode,
  finishSecretCleanup,
  grantUsable,
  loadComputerProviderSelection,
  loadAccountComputerSettings as loadSavedAccountComputerSettings,
  parseStoredComputerSettings,
  readComputerSignInState,
  recordSecretCleanup,
  refreshComputerProvider,
  revokeComputerGrant,
  savedSecretIn,
} from "@autobots/adapters";
import type { Actor, ComputerProviderSettings, ComputerProviderUpdate } from "@autobots/contracts";
import { COMPUTER_SIGN_IN_CALLBACK_PATH } from "@autobots/contracts";
import { computerProviderProblems } from "@autobots/contracts/computer";
import { ClientError } from "@autobots/core";
import type { PrismaClient } from "@autobots/db";
import { Prisma, runAsSystem, withTransactionRetry } from "@autobots/db";
import { bestEffort, getLogger } from "@autobots/logging";
import { ORPCError } from "@orpc/server";
import { requireAdmin } from "../auth/admins.js";
import type { RouterDeps } from "../router.js";

export interface ComputerProviderConfigDeps {
  prisma: PrismaClient;
  secrets: Pick<SecretStore, "put" | "load" | "delete" | "isRemote">;
  jobs: SecretCleanupDeps["jobs"];
  sandbox: SandboxProvider;
  env: Pick<
    RouterDeps["env"],
    | "sandboxProvider"
    | "adminEmails"
    | "computerSettingsEnabled"
    | "computerSignInClients"
    | "computerSignInKey"
    | "webOrigin"
  >;
  resolveHostname?: ResolveHostname;
  /** Test seam: confirm the desktop answers before saving. */
  verifyConnection?: (settings: StoredComputerSettings, signal: AbortSignal) => Promise<void>;
}

const VERIFY_TIMEOUT_MS = 20_000;

function view(
  provider: string,
  saved: StoredComputerSettings | null,
  defaultProvider: string,
  account = false,
  enabled = true,
  signIn: (id: string) => boolean = () => false,
): ComputerProviderSettings {
  if (!enabled) provider = "default";
  const values: Record<string, string> = {};
  const savedSecrets: Record<string, boolean> = {};
  const grant = saved?.provider === provider ? saved.grant : undefined;
  if (saved && saved.provider === provider && !grant) {
    for (const field of computerProviderDescriptor(provider).fields) {
      if (field.kind === "secret") savedSecrets[field.key] = Boolean(saved.values[field.key]);
      else values[field.key] = saved.values[field.key] ?? "";
    }
  }
  return {
    provider,
    defaultProvider,
    values,
    savedSecrets,
    signedIn: grant ? (grantUsable(grant) ? "active" : "expired") : null,
    providers: enabled ? computerProviderDescriptors(account, signIn) : [],
  };
}

function signInClient(deps: ComputerProviderConfigDeps, provider: string) {
  return deps.env.computerSignInClients?.find((client) => client.provider === provider);
}

async function checkedSettings(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
  input: ComputerProviderUpdate,
  previous: StoredComputerSettings | null,
  account = false,
): Promise<StoredComputerSettings> {
  if (!computerProviderDescriptors().some((provider) => provider.id === input.provider))
    throw new ClientError("BAD_REQUEST", computerProviderProblems.unknownProvider);
  try {
    const descriptor = computerProviderDescriptor(input.provider);
    if (account && !descriptor.capabilities.perAccount)
      throw new Error("Provider does not support account settings");
    const values = { ...input.values };
    const saved = computerSettingsForProvider(previous, input.provider)?.values ?? {};
    const destinationChanged = descriptor.fields.some(
      (field) => field.kind === "url" && (values[field.key] ?? "") !== (saved[field.key] ?? ""),
    );
    for (const field of descriptor.fields) {
      if (
        field.kind === "secret" &&
        !values[field.key] &&
        !destinationChanged &&
        (!field.destination || values[field.destination] === saved[field.destination])
      )
        values[field.key] = saved[field.key] ?? "";
    }
    descriptor.verify(values);
    const signal = AbortSignal.timeout(VERIFY_TIMEOUT_MS);
    for (const field of descriptor.fields) {
      if (field.kind === "url" && values[field.key])
        await assertSafeWebUrl(values[field.key]!, deps.resolveHostname, signal);
    }
    // Only the connection being left stays, for computers still on it; older ones are dropped.
    const connections: Record<string, Record<string, string>> | undefined =
      !account && previous ? { [previous.provider]: previous.values } : undefined;
    if (connections) delete connections[input.provider];
    const settings = {
      provider: input.provider,
      values,
      ...(connections && Object.keys(connections).length ? { connections } : {}),
    };
    if (deps.verifyConnection) await deps.verifyConnection(settings, signal);
    else await descriptor.verifyConnection?.(values, signal);
    return settings;
  } catch (error) {
    // Provider failures and schema errors can contain credentials: log only the error's class.
    getLogger().warn("computer_provider.verify_failed", {
      provider: input.provider,
      scope: account ? "account" : "deployment",
      "user.id": actor.userId,
      "error.name": error instanceof Error ? error.name : typeof error,
    });
    throw new ClientError("BAD_REQUEST", computerProviderProblems.verificationFailed);
  }
}

function encrypt(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
  settings: StoredComputerSettings,
  recordId?: string,
) {
  return deps.secrets.put(
    JSON.stringify(settings),
    {
      operationId: "computer-provider-config",
      traceId: "computer-provider-config",
      spaceId: actor.spaceId,
      userId: actor.userId,
      signal: new AbortController().signal,
    },
    recordId ? { recordId } : undefined,
  );
}

export async function getComputerProviderSettings(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
): Promise<ComputerProviderSettings> {
  await requireAdmin(deps, actor.userId);
  const selection = await loadComputerProviderSelection(deps.prisma, deps.secrets);
  return view(
    selection.provider,
    selection.settings,
    deps.env.sandboxProvider,
    false,
    deploymentCanChoose(deps),
  );
}

export async function updateComputerProviderSettings(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
  input: ComputerProviderUpdate,
): Promise<ComputerProviderSettings> {
  await requireAdmin(deps, actor.userId);
  if (input.provider !== "default" && !deploymentCanChoose(deps))
    throw new ORPCError("BAD_REQUEST", { message: "This deployment cannot use computer settings" });
  const existing = await loadComputerProviderSelection(deps.prisma, deps.secrets);
  if (input.provider === "default") {
    // Going back removes the saved keys; computers still on them restart on the default.
    const removed = await runAsSystem("an admin keeps computers on the deployment provider", () =>
      deps.prisma.$transaction(async (tx) => {
        const current = await tx.deploymentSettings.findUnique({
          where: { id: "default" },
          select: { computerProviderCipher: true },
        });
        await tx.deploymentSettings.upsert({
          where: { id: "default" },
          create: { id: "default", computerProvider: null, computerProviderCipher: null },
          update: { computerProvider: null, computerProviderCipher: null },
        });
        const dropped = current?.computerProviderCipher;
        if (!dropped) return undefined;
        const cleanup = deploymentSecret(dropped);
        await recordSecretCleanup(deps, tx, cleanup);
        return cleanup;
      }),
    );
    if (removed) await finishSecretCleanup(deps, removed);
    await refreshComputerProvider(deps.sandbox);
    return view("default", null, deps.env.sandboxProvider, false, deploymentCanChoose(deps));
  }
  // Blank secrets keep the saved ones, so an admin never has to see them again.
  const settings = await checkedSettings(deps, actor, input, existing.settings);
  // Owned by the deployment row, not a user or space, so no account deletion removes it.
  const stored = await encrypt(deps, actor, settings, DEPLOYMENT_COMPUTER_PROVIDER_RECORD);
  let replaced: SecretCleanup | undefined;
  try {
    // Read what this save replaces in the same transaction, so concurrent saves each remove theirs.
    replaced = await withTransactionRetry(() =>
      runAsSystem("an admin configures computers", () =>
        deps.prisma.$transaction(
          async (tx) => {
            const current = await tx.deploymentSettings.findUnique({
              where: { id: "default" },
              select: { computerProviderCipher: true },
            });
            await tx.deploymentSettings.upsert({
              where: { id: "default" },
              create: {
                id: "default",
                computerProvider: input.provider,
                computerProviderCipher: stored.ciphertext,
              },
              update: {
                computerProvider: input.provider,
                computerProviderCipher: stored.ciphertext,
              },
            });
            await savedSecretIn(deps, tx, stored.ciphertext);
            const previous = current?.computerProviderCipher;
            if (!previous || previous === stored.ciphertext) return undefined;
            const cleanup = deploymentSecret(previous);
            await recordSecretCleanup(deps, tx, cleanup);
            return cleanup;
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      ),
    );
  } catch (error) {
    await cleanUpUnsavedSecret(deps, deploymentSecret(stored.ciphertext));
    throw error;
  }
  if (replaced) await finishSecretCleanup(deps, replaced);
  await refreshComputerProvider(deps.sandbox);
  return view(input.provider, settings, deps.env.sandboxProvider);
}

/** Where computers run while an account keeps the deployment default. */
async function deploymentProvider(deps: ComputerProviderConfigDeps) {
  // Only a saved connection that still reads counts; otherwise computers use the environment's.
  const selection = await loadComputerProviderSelection(deps.prisma, deps.secrets);
  if (!routesBySettings(deps.env.sandboxProvider) || selection.provider === "default")
    return deps.env.sandboxProvider;
  return selection.provider;
}

/** Account computer settings. */
export async function getAccountComputerSettings(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
): Promise<ComputerProviderSettings> {
  const [saved, defaultProvider] = await Promise.all([
    loadSavedAccountComputerSettings(deps.prisma, deps.secrets, actor.userId),
    deploymentProvider(deps),
  ]);
  return view(
    saved?.provider ?? "default",
    saved,
    defaultProvider,
    true,
    // An account with saved keys still sees the form, so it can go back to the default.
    Boolean(deps.env.computerSettingsEnabled) &&
      (accountCanChoose(defaultProvider) || Boolean(saved)),
    (id) => Boolean(signInClient(deps, id)),
  );
}

async function assertAccountCanChoose(deps: ComputerProviderConfigDeps) {
  if (!deps.env.computerSettingsEnabled || !accountCanChoose(await deploymentProvider(deps)))
    throw new ClientError("BAD_REQUEST", computerProviderProblems.accountSettingsUnavailable);
}

function signInRedirectUri(deps: ComputerProviderConfigDeps) {
  return new URL(COMPUTER_SIGN_IN_CALLBACK_PATH, deps.env.webOrigin).href;
}

/** Where to send the browser so the account signs in to the provider. */
export async function beginAccountComputerSignIn(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
  provider: string,
): Promise<{ url: string }> {
  await assertAccountCanChoose(deps);
  const client = signInClient(deps, provider);
  if (!client || !deps.env.computerSignInKey)
    throw new ClientError("BAD_REQUEST", "This provider cannot be connected by signing in");
  return {
    url: computerSignInUrl(client, {
      userId: actor.userId,
      redirectUri: signInRedirectUri(deps),
      key: deps.env.computerSignInKey,
    }),
  };
}

/** Saves the sign-in the provider sent back as the account's connection. */
export async function completeAccountComputerSignIn(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
  input: { state: string; code: string },
): Promise<ComputerProviderSettings> {
  await assertAccountCanChoose(deps);
  if (!deps.env.computerSignInKey)
    throw new ClientError("BAD_REQUEST", "This provider cannot be connected by signing in");
  const { provider, verifier } = readComputerSignInState(input.state, {
    userId: actor.userId,
    key: deps.env.computerSignInKey,
  });
  const client = signInClient(deps, provider);
  if (!client)
    throw new ClientError("BAD_REQUEST", "This provider cannot be connected by signing in");
  const grant = await exchangeComputerSignInCode(client, {
    code: input.code,
    verifier,
    redirectUri: signInRedirectUri(deps),
    signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
  });
  return saveAccountConnection(deps, actor, () => ({ provider, values: {}, grant }));
}

export async function updateAccountComputerSettings(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
  input: ComputerProviderUpdate,
): Promise<ComputerProviderSettings> {
  // Those deployments run every computer on their own provider, never one chosen in Settings,
  // and one without computers has none for an account's private computers to fall back on.
  // Going back to the default stays open, so an account can always remove its saved keys.
  if (input.provider === "default") return saveAccountConnection(deps, actor, () => null);
  await assertAccountCanChoose(deps);
  return saveAccountConnection(deps, actor, (previous) =>
    checkedSettings(deps, actor, input, previous, true),
  );
}

/** Replaces the account's connection with what `next` builds from it, or removes it on `null`. */
async function saveAccountConnection(
  deps: ComputerProviderConfigDeps,
  actor: Actor,
  next: (
    previous: StoredComputerSettings | null,
  ) => StoredComputerSettings | null | Promise<StoredComputerSettings | null>,
): Promise<ComputerProviderSettings> {
  const mine = { userId: actor.userId, spaceId: null, kind: COMPUTER_PROVIDER_SECRET_KIND };
  const previous = await loadSavedAccountComputerSettings(deps.prisma, deps.secrets, actor.userId);
  const saved = await next(previous);
  // Serializable, so a token refresh committed meanwhile makes this read again, never act on a
  // copy the refresh replaced.
  const replace = (label: string, create?: (tx: Prisma.TransactionClient) => Promise<string>) =>
    withTransactionRetry(() =>
      runAsSystem(label, () =>
        deps.prisma.$transaction(
          async (tx) => {
            const kept = await create?.(tx);
            const rows = await tx.secret.findMany({
              where: { ...mine, ...(kept ? { id: { not: kept } } : {}) },
              select: { id: true, ciphertext: true },
            });
            // Read before the rows go: once deleted, their sign-ins could never be ended.
            const ended = await endedSignIns(deps, rows, saved);
            await tx.secret.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
            await recordRowCleanups(deps, tx, rows);
            return { rows, ended };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      ),
    );
  let replaced: Awaited<ReturnType<typeof replace>>;
  if (!saved) {
    // The account's computers move to the deployment's desktop the next time they start.
    replaced = await replace("an account goes back to the deployment's computers");
  } else {
    let stored: Awaited<ReturnType<typeof encrypt>> | undefined;
    try {
      stored = await encrypt(deps, actor, saved);
      const { id, ciphertext } = stored;
      replaced = await replace("an account saves computer settings", async (tx) => {
        // Account-level, so it outlives any one space and only its owner can read it.
        return (await tx.secret.create({ data: { ...mine, id, ciphertext } })).id;
      });
    } catch (error) {
      if (stored) await cleanUpUnsavedSecret(deps, rowSecret(stored));
      // A sign-in that was never saved could not be disconnected later, so it ends now.
      const client =
        saved.grant && saved.grant !== previous?.grant && signInClient(deps, saved.provider);
      if (client && saved.grant)
        await bestEffort(
          "revoke an unsaved computer sign-in",
          revokeComputerGrant(client, saved.grant, AbortSignal.timeout(VERIFY_TIMEOUT_MS)),
        );
      throw error;
    }
  }
  const { rows, ended } = replaced;
  // A remote secret store keeps every saved value until it is deleted there too.
  await Promise.all(rows.map((row) => finishSecretCleanup(deps, rowSecret(row))));
  await Promise.all(
    ended.map(({ client, grant }) =>
      bestEffort(
        "revoke a replaced computer sign-in",
        revokeComputerGrant(client, grant, AbortSignal.timeout(VERIFY_TIMEOUT_MS)),
      ),
    ),
  );
  await refreshComputerProvider(deps.sandbox);
  return view(
    saved?.provider ?? "default",
    saved,
    await deploymentProvider(deps),
    true,
    Boolean(deps.env.computerSettingsEnabled),
    (id) => Boolean(signInClient(deps, id)),
  );
}

function deploymentSecret(ref: string): SecretCleanup {
  return {
    kind: "deployment_computer_provider",
    recordId: DEPLOYMENT_COMPUTER_PROVIDER_RECORD,
    ref,
  };
}

/**
 * Leaving a signed-in provider ends the sign-in there too. Signing in to it again does not: the
 * provider may treat both sign-ins as one grant and end the new one with the old.
 */
async function endedSignIns(
  deps: ComputerProviderConfigDeps,
  rows: { id: string; ciphertext: string }[],
  saved: StoredComputerSettings | null,
) {
  const ended: { client: ComputerSignInClient; grant: ComputerGrant }[] = [];
  for (const row of rows) {
    let plaintext: string | undefined;
    try {
      plaintext = await deps.secrets.load(row.ciphertext, row.id);
    } catch (error) {
      // A store that is down may still hold a sign-in, so the save waits for it rather than drop
      // it unrevoked. A copy that can never be read has nothing left to end.
      if (error instanceof SecretStoreUnavailableError) throw error;
      getLogger().warn("computer_provider.replaced_copy_unreadable", { error });
    }
    const removed = plaintext === undefined ? null : parseStoredComputerSettings(plaintext);
    const client = removed?.grant && signInClient(deps, removed.provider);
    if (removed?.grant && client && removed.provider !== saved?.provider)
      ended.push({ client, grant: removed.grant });
  }
  return ended;
}

function rowSecret(row: { id: string; ciphertext: string }): SecretCleanup {
  return { kind: "secret_row", recordId: row.id, ref: row.ciphertext };
}

/** In the transaction that deletes the rows, so their store entries are removed even after a crash. */
async function recordRowCleanups(
  deps: ComputerProviderConfigDeps,
  tx: Prisma.TransactionClient,
  rows: { id: string; ciphertext: string }[],
): Promise<void> {
  for (const row of rows) await recordSecretCleanup(deps, tx, rowSecret(row));
}

function deploymentCanChoose(deps: ComputerProviderConfigDeps) {
  return Boolean(deps.env.computerSettingsEnabled) && routesBySettings(deps.env.sandboxProvider);
}

/** Whether computers on this deployment can run where Settings says. */
function routesBySettings(envProvider: string) {
  return envProvider !== "desktop" && envProvider !== "fake";
}

function accountCanChoose(deploymentProvider: string) {
  return (
    routesBySettings(deploymentProvider) && deploymentProvider !== "none" && !!deploymentProvider
  );
}

/** Where the deployment's computers run once an admin's choice in Settings applies. */
export function effectiveSandboxProvider(
  settings: { computerProvider?: string | null; computerProviderCipher?: string | null } | null,
  envProvider: string,
) {
  if (!routesBySettings(envProvider)) return envProvider;
  return (settings?.computerProviderCipher && settings.computerProvider) || envProvider;
}
