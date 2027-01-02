import { Prisma } from "./client.js";

declare const advisoryLockBrand: unique symbol;

type Branded<T> = T & { readonly [advisoryLockBrand]: true };

type ExtendedLockKey = Branded<{
  readonly kind: "extended";
  readonly key: string;
  readonly seed: 0 | 1;
}>;
type ExtendedFoldedLockKey = Branded<{
  readonly kind: "extendedFolded";
  readonly prefix: string;
  readonly lowerPart: string;
}>;
type PairLockKey = Branded<{
  readonly kind: "pair";
  readonly namespace: string;
  readonly key: string;
}>;
type SingleLockKey = Branded<{
  readonly kind: "single";
  readonly key: string;
}>;

/**
 * Typed key for a transaction-scoped Postgres advisory lock.
 *
 * Every constructor preserves the exact hash function, namespace, separator and seed it shipped
 * with so live replicas keep excluding each other across releases.
 */
type AdvisoryLockKey = ExtendedLockKey | ExtendedFoldedLockKey | PairLockKey | SingleLockKey;

type AdvisoryLockMode = "exclusive" | "shared";

type AdvisoryLockTx<K extends AdvisoryLockKey> = K extends PairLockKey
  ? Pick<Prisma.TransactionClient, "$executeRaw">
  : Pick<Prisma.TransactionClient, "$queryRaw">;

function extended(key: string, seed: 0 | 1 = 0): ExtendedLockKey {
  return { kind: "extended", key, seed } as ExtendedLockKey;
}

function joined(namespace: string, key: string): ExtendedLockKey {
  return extended(`${namespace}:${key}`, 0);
}

function pair(namespace: string, key: string): PairLockKey {
  return { kind: "pair", namespace, key } as PairLockKey;
}

function single(key: string): SingleLockKey {
  return { kind: "single", key } as SingleLockKey;
}

// Named lock keys. Never change an existing form, prefix, separator or seed without a bridge
// release; two live versions must hash the same entity to the same Postgres advisory key.

export const accountSetupLock = (userId: string) => joined("account-setup", userId);
export const approvalAccountLock = (userId: string) => joined("approval-account", userId);
export const approvalRuleLock = (owner: string, matchKind: string, value: string) =>
  joined("approval-rule", `${owner}:${matchKind}:${value}`);
/** Same database `lower()` case fold as the artifact version lookup. */
export const artifactVersionLock = (prefix: string, name: string) =>
  ({ kind: "extendedFolded", prefix, lowerPart: name }) as ExtendedFoldedLockKey;
export const botEmailSendLock = (userId: string) => joined("bot-email-send", userId);
export const botSettingsLock = (botId: string) => joined("bot-settings", botId);
export const callLock = (userId: string) => joined("call", userId);
/** Seed 1 keeps this keyspace apart from `spaceContentLock` (seed 0). */
export const computerQuotaLock = (userId: string) => extended(userId, 1);
export const computerSignInLock = (secretId: string) => pair("computer-sign-in", secretId);
export const connectionProviderLock = (scopeKey: string) => pair("connection-provider", scopeKey);
export const credentialProviderLock = (kind: string, userId: string) => single(`${kind}${userId}`);
export const devTemplateLock = (templateRef: string) => pair("dev-template", templateRef);
export const homeCacheLockKey = (homeKey: string) => pair("home-cache", homeKey);
export const invitationRecipientLock = (recipient: string) =>
  joined("invitation-recipient", recipient);
export const invitationSenderLock = (userId: string) => joined("invitation-sender", userId);
export const jobQueueOrderLock = (queueName: string) => joined("job-queue-order", queueName);
export const mcpOAuthMaterialLock = (serverId: string) => pair("mcp-oauth-material", serverId);
export const memorySuggestionLock = (botId: string, proposerUserId: string) =>
  joined("memory-suggestion", `${botId}:${proposerUserId}`);
export const messagingDeliveryLock = (provider: string, handle: string) =>
  joined("messaging_delivery", `${provider}:${handle}`);
export const messagingLinkCodeLock = (userId: string) => joined("messaging-link-code", userId);
export const messagingLinkHoldLock = (provider: string, address: string) =>
  extended(JSON.stringify(["messaging-link-hold", provider, address]), 0);
export const messagingOutboundLock = (laneKey: string) => joined("messaging_outbound", laneKey);
export const modelCredentialLock = (secretId: string) => pair("model-credential", secretId);
export const organizationConnectionLabelLock = (organizationId: string) =>
  pair("organization-connection-label", organizationId);
export const organizationJoinLock = (organizationId: string, userId: string) =>
  joined("organization-join", `${organizationId}:${userId}`);
export const organizationMembersLock = (organizationId: string) =>
  joined("organization-members", organizationId);
export const organizationSpacesLock = (organizationId: string) =>
  joined("organization-spaces", organizationId);
export const ownerScopeLock = (scope: string, userId: string) => joined(scope, userId);
export const paymentWalletLock = (userId: string) => pair("payment-wallet", userId);
export const phoneCallDailyLock = (userId: string) => pair("phone-call-daily", userId);
export const primaryBotLock = (userId: string) => joined("primary", userId);
export const pushDesktopLock = (id: string) => joined("push-desktop", id);
export const pushDeviceLock = (id: string) => joined("push-device", id);
export const pushExpoTokenLock = (digest: string) => joined("push-expo", digest);
export const pushTokenLock = (digest: string) => joined("push-token", digest);
export const pushUserLock = (userId: string) => joined("push-user", userId);
export const pushVoipTokenLock = (digest: string) => joined("push-voip", digest);
export const routineComputerLock = (userId: string) => pair("routine_computer", userId);
export const routineRunNowLock = (routineId: string, userId: string) =>
  pair("routine-run-now", `${routineId}:${userId}`);
export const spaceContentLock = (spaceId: string) => extended(spaceId, 0);
export const spacePolicyLock = (spaceId: string) => joined("space-policy", spaceId);
export const spacePolicyToolSlotLock = (slot: number) => joined("space-policy-tool", String(slot));
export const spendingLock = (userId: string) => joined("spending", userId);
export const teamChatAmbientLock = (conversationId: string) =>
  joined("team_chat.ambient", conversationId);
export const threadReadLock = (threadId: string, userId: string) =>
  joined("thread-read", `${threadId}:${userId}`);
export const userOrganizationsLock = (userId: string) => joined("organizations", userId);

function lockArguments(lock: AdvisoryLockKey): Prisma.Sql {
  if (lock.kind === "pair") return Prisma.sql`hashtext(${lock.namespace}), hashtext(${lock.key})`;
  if (lock.kind === "single") return Prisma.sql`hashtext(${lock.key})`;
  if (lock.kind === "extendedFolded")
    return Prisma.sql`hashtextextended(${lock.prefix} || lower(${lock.lowerPart}), 0)`;
  return Prisma.sql`hashtextextended(${lock.key}, ${Prisma.raw(String(lock.seed))})`;
}

/** Builds the SQL statement for `advisoryLock`, for raw SQL executors such as `JobTransaction`. */
export function advisoryLockSql(
  lock: AdvisoryLockKey,
  { mode = "exclusive" }: { mode?: AdvisoryLockMode } = {},
): Prisma.Sql {
  const fn = Prisma.raw(
    mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock",
  );
  return Prisma.sql`SELECT ${fn}(${lockArguments(lock)})::text AS "lock"`;
}

/** Builds the SQL statement for `tryAdvisoryLock`, for raw SQL executors such as `pg.PoolClient`. */
export function tryAdvisoryLockSql(lock: AdvisoryLockKey): Prisma.Sql {
  return Prisma.sql`SELECT pg_try_advisory_xact_lock(${lockArguments(lock)}) AS acquired`;
}

/** Takes a transaction-scoped advisory lock, held until the transaction ends. */
export async function advisoryLock<K extends AdvisoryLockKey>(
  tx: AdvisoryLockTx<K>,
  lock: K,
  { mode = "exclusive" }: { mode?: AdvisoryLockMode } = {},
): Promise<void> {
  if (lock.kind === "pair") {
    const exec = tx as Pick<Prisma.TransactionClient, "$executeRaw">;
    if (mode === "shared") {
      await exec.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${lock.namespace}), hashtext(${lock.key}))`;
    } else {
      await exec.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lock.namespace}), hashtext(${lock.key}))`;
    }
    return;
  }
  const query = tx as Pick<Prisma.TransactionClient, "$queryRaw">;
  if (lock.kind === "single") {
    if (mode === "shared") {
      await query.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${lock.key}))::text AS "lock"`;
    } else {
      await query.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${lock.key}))::text AS "lock"`;
    }
    return;
  }
  if (lock.kind === "extendedFolded") {
    if (mode === "shared") {
      await query.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lock.prefix} || lower(${lock.lowerPart}), 0))::text AS "lock"`;
    } else {
      await query.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock.prefix} || lower(${lock.lowerPart}), 0))::text AS "lock"`;
    }
    return;
  }
  if (mode === "shared") {
    if (lock.seed === 1) {
      await query.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lock.key}, 1))::text AS "lock"`;
    } else {
      await query.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lock.key}, 0))::text AS "lock"`;
    }
  } else if (lock.seed === 1) {
    await query.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock.key}, 1))::text AS "lock"`;
  } else {
    await query.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock.key}, 0))::text AS "lock"`;
  }
}

/** Takes a transaction-scoped advisory lock without waiting; returns whether it was acquired. */
export async function tryAdvisoryLock(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  lock: AdvisoryLockKey,
): Promise<boolean> {
  const rows =
    lock.kind === "pair"
      ? await tx.$queryRaw<
          Array<{ acquired: boolean }>
        >`SELECT pg_try_advisory_xact_lock(hashtext(${lock.namespace}), hashtext(${lock.key})) AS acquired`
      : lock.kind === "single"
        ? await tx.$queryRaw<
            Array<{ acquired: boolean }>
          >`SELECT pg_try_advisory_xact_lock(hashtext(${lock.key})) AS acquired`
        : lock.kind === "extendedFolded"
          ? await tx.$queryRaw<
              Array<{ acquired: boolean }>
            >`SELECT pg_try_advisory_xact_lock(hashtextextended(${lock.prefix} || lower(${lock.lowerPart}), 0)) AS acquired`
          : lock.seed === 1
            ? await tx.$queryRaw<
                Array<{ acquired: boolean }>
              >`SELECT pg_try_advisory_xact_lock(hashtextextended(${lock.key}, 1)) AS acquired`
            : await tx.$queryRaw<
                Array<{ acquired: boolean }>
              >`SELECT pg_try_advisory_xact_lock(hashtextextended(${lock.key}, 0)) AS acquired`;
  return rows[0]?.acquired === true;
}
