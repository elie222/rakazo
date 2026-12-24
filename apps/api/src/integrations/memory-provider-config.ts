import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { AccountMemoryProviderValue } from "@rakazo/adapters";
import {
  ACCOUNT_MEMORY_PROVIDER_KIND,
  accountMemoryConnection,
  accountMemoryProviderWhere,
  assertMemoryProviderSettings,
  classifyMemoryProviderSettings,
  createMemoryProvider,
  isUnreadableAccountMemoryProvider,
  keptMemoryProviderSettings,
  loadAccountMemoryProvider,
  MemoryProviderPrivateEndpointRequiredError,
  memoryProviderConnectionLabel,
  memoryProviderCredentialTarget,
  memoryProviderRequiresPrivateEndpoint,
  prepareMemoryProviderConnection,
  spaceMemoryConnection,
  toStringRecord,
} from "@rakazo/adapters";
import type { Actor, SettingsScope } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { findSpaceMemoryConfig, Prisma, requireSpaceOwner, withTransactionRetry } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

interface MemoryProviderConfigDeps {
  prisma: PrismaClient;
  env?: { mcpAllowPrivateEndpoint?: boolean };
  secrets: Pick<SecretStore, "put" | "load" | "delete">;
  /** Test seam: override DNS/trust classification without probing. */
  classifySettings?: (
    provider: string,
    settings: Record<string, string>,
  ) => Promise<Record<string, string>>;
  /** Test seam: override prepare/probe. */
  prepareConnection?: (
    input: Parameters<typeof prepareMemoryProviderConnection>[0],
  ) => ReturnType<typeof prepareMemoryProviderConnection>;
}

/**
 * The copy a memory provider call acts on: the account's, which every Space of this user follows,
 * or the Space's own, which overrides it for every member. Omitted means the Space's when it has
 * one, so apps that predate the account copy keep editing what they show.
 */
async function memoryConfigCopy(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  requested: SettingsScope | undefined,
  write: boolean,
): Promise<SettingsScope> {
  const scope =
    requested ??
    ((await deps.prisma.spaceMemoryConfig.findUnique({
      where: { spaceId: actor.spaceId },
      select: { id: true },
    }))
      ? "space"
      : "account");
  // A Space's provider holds what every member's bots remember there, so its owner decides it.
  if (scope === "space" && write) await requireSpaceOwner(deps.prisma, actor);
  return scope;
}

type MemoryScope = "isolated" | "shared";

class MemoryProviderNotConnectedError extends ClientError {
  constructor() {
    super("NOT_FOUND", "No memory provider is connected.");
  }
}

/** The saved connection of one copy, read the same way whichever table holds it. */
interface SavedConnection {
  connectionVersion: string;
  provider: string;
  settings: Record<string, string>;
  defaultMemoryScope: MemoryScope;
  secretId: string;
  savedAt: Date;
  loadCredentials(): Promise<Record<string, string>>;
}

async function findSaved(
  deps: Pick<MemoryProviderConfigDeps, "prisma" | "secrets">,
  actor: Actor,
  scope: SettingsScope,
): Promise<SavedConnection | null> {
  if (scope === "account") {
    const account = await loadAccountMemoryProvider(deps.prisma, deps.secrets, actor.userId);
    return account
      ? {
          ...accountMemoryConnection(account, actor.userId),
          secretId: account.secret.id,
          savedAt: account.savedAt,
        }
      : null;
  }
  const config = await deps.prisma.spaceMemoryConfig.findUnique({
    where: { spaceId: actor.spaceId },
    include: { secret: true },
  });
  return config
    ? {
        ...spaceMemoryConnection(config, deps.secrets),
        secretId: config.secretId,
        savedAt: config.updatedAt,
      }
    : null;
}

function connectionVersion(secretId: string, updatedAt: Date) {
  return createHash("sha256")
    .update(secretId)
    .update(":")
    .update(updatedAt.toISOString())
    .digest("hex");
}

function nextSpaceUpdate(updatedAt: Date) {
  return new Date(Math.max(Date.now(), updatedAt.getTime() + 1));
}

function connectionChanged() {
  return new ClientError(
    "CONFLICT",
    "The memory provider was changed somewhere else. Reopen Memory to see it.",
  );
}

function checkConnection(
  expected: string | undefined,
  current: { secretId: string; updatedAt: Date } | null,
) {
  if (expected && (!current || expected !== connectionVersion(current.secretId, current.updatedAt)))
    throw connectionChanged();
}

export async function readMemoryProviderConfig(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  requested: SettingsScope | undefined,
) {
  const scope = await memoryConfigCopy(deps, actor, requested, false);
  const saved = await findSaved(deps, actor, scope).catch((error: unknown) => {
    // A record that opens but no longer reads as a connection shows as nothing connected, so
    // connecting again replaces it. Any other failure is a read to retry.
    if (scope === "space" || !isUnreadableAccountMemoryProvider(error)) {
      throw error;
    }
    getLogger().warn("Account memory provider could not be read", {
      "error.message": error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  return saved ? serializeSpaceMemoryConfig({ ...saved, updatedAt: saved.savedAt }) : null;
}

export async function persistMemoryProviderConfig(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  input: {
    scope?: SettingsScope;
    provider: string;
    settings: Record<string, string>;
    credentials: Record<string, string>;
    defaultMemoryScope: "isolated" | "shared";
    expectedEmpty?: true;
  },
) {
  const scope = await memoryConfigCopy(deps, actor, input.scope, true);
  const expectedAccountSecretId =
    input.expectedEmpty && scope === "account"
      ? await loadAccountMemoryProvider(deps.prisma, deps.secrets, actor.userId)
          .then((account) => {
            if (account) throw connectionChanged();
            return null;
          })
          .catch((error: unknown) => {
            if (!isUnreadableAccountMemoryProvider(error)) throw error;
            return error.secretId;
          })
      : undefined;
  return saveMemoryProviderConnection(deps, actor, scope, input, {
    defaultMemoryScope: input.defaultMemoryScope,
    expectedEmpty: input.expectedEmpty,
    expectedAccountSecretId,
  });
}

/** Changes the connected provider's settings; empty or missing credentials keep the stored ones. */
export async function updateMemoryProviderConfig(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  input: {
    scope?: SettingsScope;
    settings: Record<string, string>;
    credentials: Record<string, string>;
    expectedConnection?: string;
  },
) {
  const scope = await memoryConfigCopy(deps, actor, input.scope, true);
  const existing = await findSaved(deps, actor, scope);
  checkConnection(
    input.expectedConnection,
    existing && { secretId: existing.secretId, updatedAt: existing.savedAt },
  );
  if (!existing) throw new MemoryProviderNotConnectedError();
  let movesCredentials: boolean;
  try {
    movesCredentials =
      memoryProviderCredentialTarget(existing.provider, input.settings) !==
      memoryProviderCredentialTarget(existing.provider, existing.settings);
  } catch (error) {
    throw new ORPCError("BAD_REQUEST", {
      message: error instanceof Error ? error.message : "Invalid memory provider settings",
    });
  }
  // What is stored now, when it can be read. It is only compared below, never sent anywhere when
  // the connection moves.
  const stored = await existing.loadCredentials().catch((error: unknown) => error);
  const storedCredentials = stored instanceof Error ? null : (stored as Record<string, string>);
  let credentials: Record<string, string>;
  if (movesCredentials) {
    // The stored secret never follows the provider somewhere else: only what was entered is
    // used, and the provider's own validation decides whether that is enough (a self-hosted server
    // may run without a key).
    credentials = { ...input.credentials };
  } else {
    const entered = Object.fromEntries(
      Object.entries(input.credentials).filter(([, value]) => Boolean(value)),
    );
    if (storedCredentials) {
      credentials = { ...storedCredentials, ...entered };
    } else {
      // A stored key that can't be read (a rotated secret store, a legacy record, an outage) must
      // not block an owner who typed a replacement. With nothing typed, the failure is surfaced
      // instead of looking like a missing key.
      if (Object.keys(entered).length === 0) throw stored;
      getLogger().warn("Stored memory provider credentials could not be read", {
        "error.message": stored instanceof Error ? stored.message : String(stored),
      });
      credentials = entered;
    }
  }
  // Authorize only the connection the owner saw when opting into replay.
  const resend = input.settings.retryMissed === "true";
  if (resend && (!input.expectedConnection || !storedCredentials)) throw connectionChanged();
  return saveMemoryProviderConnection(
    deps,
    actor,
    scope,
    {
      provider: existing.provider,
      settings: {
        ...keptMemoryProviderSettings(existing.provider, existing.settings),
        ...input.settings,
        ...(!movesCredentials && typeof existing.settings.baseUrl === "string"
          ? { baseUrl: existing.settings.baseUrl }
          : {}),
      },
      credentials,
    },
    {
      replacesSecretId: existing.secretId,
      resend,
      previous: existing,
      readAt: existing.savedAt,
      storedCredentials,
      defaultMemoryScope: existing.defaultMemoryScope,
    },
  );
}

function sameCredentials(a: Record<string, string>, b: Record<string, string>) {
  const canonical = (value: Record<string, string>) =>
    JSON.stringify(Object.entries(value).sort(([x], [y]) => x.localeCompare(y)));
  return canonical(a) === canonical(b);
}

/**
 * Connects a provider, or with `replacesSecretId` updates that exact connection: the update is
 * refused when the connection was disconnected or replaced meanwhile, and keeps its default scope.
 * When the credentials to save equal `storedCredentials`, the same secret record is kept, so work
 * bound to this connection (pending memory cleanup) continues across the edit, including an edit
 * that only changes which outside banks are read.
 */
async function saveMemoryProviderConnection(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  scope: SettingsScope,
  input: {
    provider: string;
    settings: Record<string, string>;
    credentials: Record<string, string>;
  },
  target:
    | {
        defaultMemoryScope: MemoryScope;
        expectedEmpty?: true;
        expectedAccountSecretId?: string | null;
      }
    | {
        replacesSecretId: string;
        resend: boolean;
        previous: SavedConnection;
        /** When the connection was read; a save since then means another edit won. */
        readAt: Date;
        storedCredentials: Record<string, string> | null;
        /** The account copy keeps it; a Space's reads its own again when it saves. */
        defaultMemoryScope: MemoryScope;
      },
) {
  let prepared: Awaited<ReturnType<typeof prepareMemoryProviderConnection>>;
  try {
    assertMemoryProviderSettings(input.provider, input.settings);
    const classify = deps.classifySettings ?? classifyMemoryProviderSettings;
    const prepare = deps.prepareConnection ?? prepareMemoryProviderConnection;
    // Trust is decided by the addresses a host resolves to, so it is checked only once classified,
    // and before any credentialed probe so private endpoints stay operator-authorized.
    const classifiedSettings = await classify(input.provider, input.settings);
    if (
      memoryProviderRequiresPrivateEndpoint(input.provider, classifiedSettings) &&
      deps.env?.mcpAllowPrivateEndpoint !== true
    ) {
      throw new ORPCError("FORBIDDEN");
    }
    prepared = await prepare({
      ...input,
      settings: classifiedSettings,
      allowPrivateEndpoint: deps.env?.mcpAllowPrivateEndpoint === true,
    });
    // Defense in depth if prepare reclassified further.
    if (
      memoryProviderRequiresPrivateEndpoint(prepared.provider, prepared.settings) &&
      deps.env?.mcpAllowPrivateEndpoint !== true
    ) {
      throw new ORPCError("FORBIDDEN");
    }
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    if (error instanceof MemoryProviderPrivateEndpointRequiredError) {
      throw new ORPCError("FORBIDDEN");
    }
    throw new ORPCError("BAD_REQUEST", {
      message: error instanceof Error ? error.message : "Memory provider connection failed",
    });
  }
  // The form's choice is single-use. A client cannot supply a replay destination.
  delete prepared.settings.retryMissed;
  delete prepared.settings.retryFrom;
  const unchangedCredentials =
    "replacesSecretId" in target &&
    target.storedCredentials &&
    sameCredentials(prepared.credentials, target.storedCredentials);
  if (
    "previous" in target &&
    target.storedCredentials &&
    (target.resend || target.previous.settings.retryFrom)
  ) {
    const { previous, storedCredentials } = target;
    // Read-only banks require re-entering the key but do not change where a turn is written.
    const identity = (settings: Record<string, string>) =>
      createMemoryProvider(
        previous.provider,
        settings,
        storedCredentials,
        previous.connectionVersion,
      ).connectionIdentity;
    const from = identity(previous.settings);
    if (from && unchangedCredentials && from === identity(prepared.settings)) {
      if (previous.settings.retryFrom) prepared.settings.retryFrom = previous.settings.retryFrom;
    } else if (from && target.resend) {
      prepared.settings.retryFrom = from;
    }
  }
  if (scope === "account") {
    return saveAccountConnection(
      deps,
      actor,
      { ...prepared, defaultMemoryScope: target.defaultMemoryScope },
      "replacesSecretId" in target ? target.replacesSecretId : target.expectedAccountSecretId,
    );
  }
  const keptSecretId = unchangedCredentials ? target.replacesSecretId : null;
  const stored = keptSecretId
    ? null
    : await deps.secrets.put(JSON.stringify(prepared.credentials), {
        operationId: "memory-provider-config",
        traceId: "memory-provider-config",
        spaceId: actor.spaceId,
        userId: actor.userId,
        signal: new AbortController().signal,
      });
  let saved: {
    config: Parameters<typeof serializeSpaceMemoryConfig>[0];
    replaced: { id: string; ciphertext: string } | null;
  };
  try {
    saved = await withTransactionRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          const existing = await findSpaceMemoryConfig(tx, actor.spaceId);
          let defaultMemoryScope: "isolated" | "shared";
          if ("replacesSecretId" in target) {
            // A disconnect or another save racing this update must not be overwritten: the stored
            // credentials it decided on belong to the connection it read.
            if (
              !existing ||
              existing.secretId !== target.replacesSecretId ||
              existing.updatedAt.getTime() !== target.readAt.getTime()
            ) {
              throw new ORPCError("NOT_FOUND");
            }
            defaultMemoryScope = existing.defaultMemoryScope === "shared" ? "shared" : "isolated";
          } else {
            if (target.expectedEmpty && existing) throw connectionChanged();
            defaultMemoryScope = target.defaultMemoryScope;
          }
          const secret = stored
            ? await tx.secret.create({
                data: {
                  id: stored.id,
                  userId: actor.userId,
                  spaceId: actor.spaceId,
                  kind: "memory-provider",
                  ciphertext: stored.ciphertext,
                },
              })
            : await tx.secret.update({
                where: { id: keptSecretId as string },
                data: { userId: actor.userId },
              });
          const connection = {
            userId: actor.userId,
            provider: prepared.provider,
            settings: prepared.settings,
            secretId: secret.id,
            defaultMemoryScope,
          };
          const config = await tx.spaceMemoryConfig.upsert({
            where: { spaceId: actor.spaceId },
            create: { spaceId: actor.spaceId, ...connection },
            update: {
              ...connection,
              ...(existing && { updatedAt: nextSpaceUpdate(existing.updatedAt) }),
            },
          });
          let replaced: { id: string; ciphertext: string } | null = null;
          if (existing && existing.secretId !== secret.id) {
            replaced = await tx.secret.findUnique({
              where: { id: existing.secretId },
              select: { id: true, ciphertext: true },
            });
            await tx.secret.deleteMany({ where: { id: existing.secretId } });
          }
          return { config, replaced };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch (error) {
    // A remote secret store keeps the value it was given until it is deleted there too.
    if (stored) await deleteStoredSecret(deps, stored);
    throw error;
  }
  if (saved.replaced) {
    await deleteStoredSecret(deps, saved.replaced);
  }
  return serializeSpaceMemoryConfig(saved.config);
}

/** Best effort, but logged: a value left in a remote secret store needs an operator to remove it. */
async function deleteStoredSecret(
  deps: MemoryProviderConfigDeps,
  secret: { id: string; ciphertext: string },
) {
  await deps.secrets.delete(secret.ciphertext, secret.id).catch((error: unknown) => {
    getLogger().warn("Memory provider secret could not be removed from the secret store", {
      "secret.id": secret.id,
      "error.message": error instanceof Error ? error.message : String(error),
    });
  });
}

export async function updateMemoryProviderDefaultScope(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  input: {
    scope?: SettingsScope;
    defaultMemoryScope: MemoryScope;
    expectedConnection?: string;
  },
) {
  const scope = await memoryConfigCopy(deps, actor, input.scope, true);
  if (scope === "account") {
    const account = await loadAccountMemoryProvider(deps.prisma, deps.secrets, actor.userId);
    checkConnection(
      input.expectedConnection,
      account && { secretId: account.secret.id, updatedAt: account.savedAt },
    );
    if (!account) throw new MemoryProviderNotConnectedError();
    const { provider, settings, credentials } = account;
    return saveAccountConnection(
      deps,
      actor,
      { provider, settings, credentials, defaultMemoryScope: input.defaultMemoryScope },
      account.secret.id,
    );
  }
  const updated = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const existing = await findSpaceMemoryConfig(tx, actor.spaceId);
        checkConnection(input.expectedConnection, existing);
        if (!existing) throw new MemoryProviderNotConnectedError();
        return tx.spaceMemoryConfig.update({
          where: { id: existing.id },
          data: {
            defaultMemoryScope: input.defaultMemoryScope,
            updatedAt: nextSpaceUpdate(existing.updatedAt),
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return serializeSpaceMemoryConfig(updated);
}

/**
 * Seals the account's connection as a new record and removes the one it replaces. With
 * `replacesSecretId`, the save is refused when another save or a disconnect came first.
 */
async function saveAccountConnection(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  value: AccountMemoryProviderValue,
  replacesSecretId?: string | null,
) {
  const stored = await deps.secrets.put(JSON.stringify(value), {
    operationId: "memory-provider-config",
    traceId: "memory-provider-config",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: new AbortController().signal,
  });
  let saved: { savedAt: Date; replaced: Array<{ id: string; ciphertext: string }> };
  try {
    saved = await withTransactionRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          const replaced = await tx.secret.findMany({
            where: accountMemoryProviderWhere(actor.userId),
            orderBy: { createdAt: "desc" },
            select: { id: true, ciphertext: true },
          });
          if (replacesSecretId !== undefined && (replaced[0]?.id ?? null) !== replacesSecretId) {
            throw connectionChanged();
          }
          const secret = await tx.secret.create({
            data: {
              id: stored.id,
              userId: actor.userId,
              // No Space, so every Space that follows the account can read it.
              spaceId: null,
              kind: ACCOUNT_MEMORY_PROVIDER_KIND,
              ciphertext: stored.ciphertext,
            },
          });
          await tx.secret.deleteMany({ where: { id: { in: replaced.map((row) => row.id) } } });
          return { savedAt: secret.createdAt, replaced };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch (error) {
    await deleteStoredSecret(deps, stored);
    throw error;
  }
  for (const secret of saved.replaced) await deleteStoredSecret(deps, secret);
  return serializeSpaceMemoryConfig({ ...value, secretId: stored.id, updatedAt: saved.savedAt });
}

export function serializeSpaceMemoryConfig(config: {
  provider: string;
  settings: unknown;
  defaultMemoryScope: string;
  updatedAt: Date;
  secretId?: string;
}) {
  const settings = toStringRecord(config.settings);
  delete settings.retryFrom;
  const connectionLabel = memoryProviderConnectionLabel(config.provider, settings);
  return {
    provider: config.provider,
    settings,
    defaultMemoryScope: config.defaultMemoryScope as "isolated" | "shared",
    updatedAt: config.updatedAt.toISOString(),
    ...(config.secretId && {
      connectionVersion: connectionVersion(config.secretId, config.updatedAt),
    }),
    ...(connectionLabel === undefined ? {} : { connectionLabel }),
  };
}

export async function disconnectMemoryProvider(
  deps: MemoryProviderConfigDeps,
  actor: Actor,
  requested?: SettingsScope,
  expectedConnection?: string,
) {
  const scope = await memoryConfigCopy(deps, actor, requested, true);
  if (scope === "account") {
    const account = expectedConnection ? await findSaved(deps, actor, scope) : null;
    checkConnection(
      expectedConnection,
      account && { secretId: account.secretId, updatedAt: account.savedAt },
    );
    const removed = await withTransactionRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          const rows = await tx.secret.findMany({
            where: accountMemoryProviderWhere(actor.userId),
            orderBy: { createdAt: "desc" },
            select: { id: true, ciphertext: true },
          });
          if (account && rows[0]?.id !== account.secretId) throw connectionChanged();
          await tx.secret.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
          return rows;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
    for (const secret of removed) await deleteStoredSecret(deps, secret);
    return { ok: true as const };
  }
  await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const existing = await findSpaceMemoryConfig(tx, actor.spaceId);
        checkConnection(expectedConnection, existing);
        if (!existing) return;
        await tx.spaceMemoryConfig.delete({ where: { id: existing.id } });
        await tx.secret.deleteMany({ where: { id: existing.secretId } });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return { ok: true as const };
}
