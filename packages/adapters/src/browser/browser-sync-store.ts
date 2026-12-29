import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import type {
  BrowserSyncConfigPatch,
  BrowserSyncConnectionView,
  BrowserSyncConnectResult,
  BrowserSyncMode,
  BrowserSyncSitePayload,
  BrowserSyncSiteSummary,
  BrowserSyncStatus,
  BrowserSyncStoredSite,
} from "@rakazo/contracts";
import {
  BrowserSyncModeSchema,
  BrowserSyncStoredSiteSchema,
  cookieDomainCrossesExcluded,
  encodeBrowserSyncConnectionCode,
  isBrowserSyncHostAllowed,
  normalizeBrowserSyncHost,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { isPermanentDecryptFailure } from "../secrets/secrets.js";

const TOKEN_PREFIX = "rks_";
const MAX_SITES_PER_CONNECTION = 250;
/** Keep every single site safely under the 1 MiB supervisor request cap. */
const MAX_SITE_PAYLOAD_BYTES = 600 * 1024;
/** Bound concurrent scrypt/AES-GCM calls per upload so one request cannot saturate CPU. */
const MAX_ENCRYPT_CONCURRENCY = 4;

interface BrowserSyncAuthConnection {
  id: string;
  spaceId: string;
  spaceName: string;
  userId: string;
  name: string;
  mode: BrowserSyncMode;
  allowedHosts: string[];
  excludedHosts: string[];
  paused: boolean;
  revision: number;
  pairedAt: Date | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
}

interface DecryptedBrowserSyncState {
  connectionId: string;
  userId: string;
  revision: number;
  sites: BrowserSyncStoredSite[];
}

interface LockedConnectionRow {
  id: string;
  userId: string;
  mode: string;
  allowedHosts: string[];
  excludedHosts: string[];
  paused: boolean;
  revision: number;
  pairedAt: Date | null;
  revokedAt: Date | null;
}

function browserSyncTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function generateBrowserSyncToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/** Deterministic AAD bound to connection + siteKey so concurrent upserts never mismatch AAD. */
function siteSecretRecordId(connectionId: string, siteKey: string): string {
  return `browser-sync:${connectionId}:${siteKey}`;
}

function toMode(raw: string): BrowserSyncMode {
  return BrowserSyncModeSchema.catch("allowlist").parse(raw);
}

function toConnectionView(
  row: {
    id: string;
    userId: string;
    name: string;
    mode: string;
    allowedHosts: string[];
    excludedHosts: string[];
    paused: boolean;
    revision: number;
    pairedAt: Date | null;
    lastSyncedAt: Date | null;
    createdAt: Date;
  },
  viewerUserId?: string,
): BrowserSyncConnectionView {
  return {
    id: row.id,
    name: row.name,
    mode: toMode(row.mode),
    allowedHosts: row.allowedHosts,
    excludedHosts: row.excludedHosts,
    paused: row.paused,
    revision: row.revision,
    pairedAt: row.pairedAt ? row.pairedAt.toISOString() : null,
    lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    ownedByCaller: viewerUserId ? row.userId === viewerUserId : true,
  };
}

function toSiteSummary(row: {
  siteKey: string;
  origin: string;
  cookieCount: number;
  storageCount: number;
  updatedAt: Date;
}): BrowserSyncSiteSummary {
  return {
    siteKey: row.siteKey,
    origin: row.origin,
    cookieCount: row.cookieCount,
    storageCount: row.storageCount,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function secretContext(spaceId: string, userId: string, signal?: AbortSignal): AdapterContext {
  const id = randomUUID();
  return {
    spaceId,
    userId,
    operationId: id,
    traceId: id,
    signal: signal ?? new AbortController().signal,
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((value) => set.has(value));
}

export async function readBrowserSyncStatus(
  prisma: PrismaClient,
  spaceId: string,
  enabled: boolean,
  viewerUserId?: string,
): Promise<BrowserSyncStatus> {
  if (!enabled) {
    return { enabled: false, connection: null, sites: [] };
  }
  const connection = await prisma.browserSyncConnection.findFirst({
    where: { spaceId, revokedAt: null },
    include: {
      sites: {
        orderBy: [{ updatedAt: "desc" }, { siteKey: "asc" }],
        select: {
          siteKey: true,
          origin: true,
          cookieCount: true,
          storageCount: true,
          updatedAt: true,
        },
      },
    },
  });
  if (!connection) {
    return { enabled: true, connection: null, sites: [] };
  }
  return {
    enabled: true,
    connection: toConnectionView(connection, viewerUserId),
    sites: connection.sites.map(toSiteSummary),
  };
}

export async function createBrowserSyncConnection(
  prisma: PrismaClient,
  actor: { spaceId: string; userId: string },
  input: { name?: string },
  apiUrl: string,
): Promise<BrowserSyncConnectResult> {
  const token = generateBrowserSyncToken();
  const tokenHash = browserSyncTokenHash(token);
  const now = new Date();

  const { created, spaceName } = await prisma.$transaction(async (tx) => {
    // Lock the space row so concurrent connect calls never collide on the active-space unique index.
    const [space] = await tx.$queryRaw<Array<{ id: string; name: string }>>`
      SELECT id, name FROM spaces WHERE id = ${actor.spaceId} FOR UPDATE
    `;
    if (!space) throw new ClientError("NOT_FOUND", "Space not found");
    const existing = await tx.browserSyncConnection.findMany({
      where: { spaceId: actor.spaceId, revokedAt: null },
      select: { id: true, name: true },
    });
    const prior = existing[0];
    if (existing.length > 0) {
      const ids = existing.map((row) => row.id);
      await tx.browserSyncSite.deleteMany({ where: { connectionId: { in: ids } } });
      await tx.browserSyncConnection.updateMany({
        where: { id: { in: ids } },
        data: { revokedAt: now, revision: { increment: 1 } },
      });
    }
    // Always start in an empty allowlist so pasting a connection code never initiates broad collection.
    const name = input.name?.trim() || prior?.name || "Chrome";
    const row = await tx.browserSyncConnection.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name,
        tokenHash,
        mode: "allowlist",
        allowedHosts: [],
        excludedHosts: [],
        paused: false,
        revision: 0,
        pairedAt: null,
      },
    });
    return { created: row, spaceName: space.name };
  });

  let apiUrlEnd = apiUrl.length;
  while (apiUrlEnd > 0 && apiUrl.charCodeAt(apiUrlEnd - 1) === 47) apiUrlEnd -= 1;
  const normalizedApiUrl = apiUrl.slice(0, apiUrlEnd);
  return {
    connection: toConnectionView(created, actor.userId),
    connectionCode: encodeBrowserSyncConnectionCode({
      apiUrl: normalizedApiUrl,
      token,
      spaceName,
    }),
    apiUrl: normalizedApiUrl,
    token,
    spaceName,
  };
}

/** Mark the connection as paired once the Chrome extension completes its first authenticated call. */
export async function markBrowserSyncPaired(
  prisma: PrismaClient,
  connectionId: string,
): Promise<boolean> {
  return runAsSystem("mark browser sync connection paired", async () => {
    const result = await prisma.browserSyncConnection.updateMany({
      where: { id: connectionId, revokedAt: null, pairedAt: null },
      data: { pairedAt: new Date() },
    });
    return result.count > 0;
  });
}

export async function updateBrowserSyncConnection(
  prisma: PrismaClient,
  spaceId: string,
  patch: BrowserSyncConfigPatch,
  actorUserId: string,
  expectedConnectionId?: string,
): Promise<BrowserSyncStatus> {
  await prisma.$transaction(async (tx) => {
    const [existing] = expectedConnectionId
      ? await tx.$queryRaw<LockedConnectionRow[]>`
          SELECT id, "userId", mode, "allowedHosts", "excludedHosts", paused, revision, "pairedAt", "revokedAt"
          FROM browser_sync_connections
          WHERE id = ${expectedConnectionId} AND "spaceId" = ${spaceId} AND "revokedAt" IS NULL
          FOR UPDATE
        `
      : await tx.$queryRaw<LockedConnectionRow[]>`
          SELECT id, "userId", mode, "allowedHosts", "excludedHosts", paused, revision, "pairedAt", "revokedAt"
          FROM browser_sync_connections
          WHERE "spaceId" = ${spaceId} AND "revokedAt" IS NULL
          FOR UPDATE
        `;
    if (!existing) {
      throw expectedConnectionId
        ? new ClientError("UNAUTHORIZED", "Browser sync token has been revoked.")
        : new ClientError("NOT_FOUND", "No Chrome browser is connected.");
    }
    if (existing.userId !== actorUserId) {
      throw new ClientError(
        "FORBIDDEN",
        "Only the user who connected Chrome can modify its sync settings.",
      );
    }
    const existingMode = toMode(existing.mode);
    const nextMode = patch.mode ?? existingMode;
    const nextAllowed = patch.allowedHosts ?? existing.allowedHosts;
    const nextExcluded = patch.excludedHosts ?? existing.excludedHosts;
    const nextPolicy = {
      mode: nextMode,
      allowedHosts: nextAllowed,
      excludedHosts: nextExcluded,
    };

    const existingSites = await tx.browserSyncSite.findMany({
      where: { connectionId: existing.id },
      select: { id: true, siteKey: true },
    });
    const removedSiteIds = existingSites
      .filter((site) => !isBrowserSyncHostAllowed(site.siteKey, nextPolicy))
      .map((site) => site.id);
    if (removedSiteIds.length > 0) {
      await tx.browserSyncSite.deleteMany({ where: { id: { in: removedSiteIds } } });
    }

    const policyChanged =
      nextMode !== existingMode ||
      !sameStringSet(nextAllowed, existing.allowedHosts) ||
      !sameStringSet(nextExcluded, existing.excludedHosts);
    const shouldBumpRevision =
      removedSiteIds.length > 0 || patch.paused !== undefined || policyChanged;

    await tx.browserSyncConnection.update({
      where: { id: existing.id },
      data: {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
        mode: nextMode,
        allowedHosts: nextAllowed,
        excludedHosts: nextExcluded,
        ...(shouldBumpRevision ? { revision: existing.revision + 1 } : {}),
      },
    });
  });
  return readBrowserSyncStatus(prisma, spaceId, true, actorUserId);
}

export async function removeBrowserSyncSite(
  prisma: PrismaClient,
  spaceId: string,
  siteKey: string,
  actorUserId: string,
  expectedConnectionId?: string,
): Promise<BrowserSyncStatus> {
  const normalized = normalizeBrowserSyncHost(siteKey);
  if (!normalized) throw new ClientError("BAD_REQUEST", "Invalid site host.");
  await prisma.$transaction(async (tx) => {
    const [existing] = expectedConnectionId
      ? await tx.$queryRaw<LockedConnectionRow[]>`
          SELECT id, "userId", mode, "allowedHosts", "excludedHosts", paused, revision, "pairedAt", "revokedAt"
          FROM browser_sync_connections
          WHERE id = ${expectedConnectionId} AND "spaceId" = ${spaceId} AND "revokedAt" IS NULL
          FOR UPDATE
        `
      : await tx.$queryRaw<LockedConnectionRow[]>`
          SELECT id, "userId", mode, "allowedHosts", "excludedHosts", paused, revision, "pairedAt", "revokedAt"
          FROM browser_sync_connections
          WHERE "spaceId" = ${spaceId} AND "revokedAt" IS NULL
          FOR UPDATE
        `;
    if (!existing) {
      throw expectedConnectionId
        ? new ClientError("UNAUTHORIZED", "Browser sync token has been revoked.")
        : new ClientError("NOT_FOUND", "No Chrome browser is connected.");
    }
    if (existing.userId !== actorUserId) {
      throw new ClientError(
        "FORBIDDEN",
        "Only the user who connected Chrome can remove synced sites.",
      );
    }
    const mode = toMode(existing.mode);
    const nextAllowed = existing.allowedHosts.filter((host) => host !== normalized);
    // If the removed host would still be allowed (via "all" mode or a parent host in allowedHosts),
    // explicitly exclude it so Chrome stops syncing it and parent cookies cannot cross into it.
    const stillAllowed = isBrowserSyncHostAllowed(normalized, {
      mode,
      allowedHosts: nextAllowed,
      excludedHosts: existing.excludedHosts,
    });
    const nextExcluded = stillAllowed
      ? [...new Set([...existing.excludedHosts, normalized])].sort()
      : existing.excludedHosts;
    const nextPolicy = {
      mode,
      allowedHosts: nextAllowed,
      excludedHosts: nextExcluded,
    };

    const storedSites = await tx.browserSyncSite.findMany({
      where: { connectionId: existing.id },
      select: { id: true, siteKey: true },
    });
    const deleteIds = storedSites
      .filter(
        (site) =>
          site.siteKey === normalized || !isBrowserSyncHostAllowed(site.siteKey, nextPolicy),
      )
      .map((site) => site.id);
    if (deleteIds.length > 0) {
      await tx.browserSyncSite.deleteMany({ where: { id: { in: deleteIds } } });
    }
    await tx.browserSyncConnection.update({
      where: { id: existing.id },
      data: {
        allowedHosts: nextAllowed,
        excludedHosts: nextExcluded,
        revision: existing.revision + 1,
      },
    });
  });
  return readBrowserSyncStatus(prisma, spaceId, true, actorUserId);
}

export async function disconnectBrowserSync(
  prisma: PrismaClient,
  spaceId: string,
  expectedConnectionId?: string,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const active = expectedConnectionId
      ? await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM browser_sync_connections
          WHERE id = ${expectedConnectionId} AND "spaceId" = ${spaceId} AND "revokedAt" IS NULL
          FOR UPDATE
        `
      : await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM browser_sync_connections
          WHERE "spaceId" = ${spaceId} AND "revokedAt" IS NULL
          FOR UPDATE
        `;
    if (active.length === 0) return false;
    const ids = active.map((row) => row.id);
    await tx.browserSyncSite.deleteMany({ where: { connectionId: { in: ids } } });
    await tx.browserSyncConnection.updateMany({
      where: { id: { in: ids } },
      data: { revokedAt: new Date(), revision: { increment: 1 } },
    });
    return true;
  });
}

/** Revoke any browser sync connection created by a member who left or was removed from the space. */
export async function revokeMemberBrowserSync(
  prisma: PrismaClient,
  spaceId: string,
  userId: string,
): Promise<boolean> {
  return runAsSystem("revoke browser sync after member departure", async () => {
    return prisma.$transaction(async (tx) => {
      const active = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM browser_sync_connections
        WHERE "spaceId" = ${spaceId} AND "userId" = ${userId} AND "revokedAt" IS NULL
        FOR UPDATE
      `;
      if (active.length === 0) return false;
      const ids = active.map((row) => row.id);
      await tx.browserSyncSite.deleteMany({ where: { connectionId: { in: ids } } });
      await tx.browserSyncConnection.updateMany({
        where: { id: { in: ids } },
        data: { revokedAt: new Date(), revision: { increment: 1 } },
      });
      return true;
    });
  });
}

/**
 * Only a Space owner whose account is on may push or manage synced browser sessions. A
 * deactivated account keeps the Spaces it owns, so ownership alone does not show that.
 */
async function isActiveSpaceOwner(
  db: Pick<PrismaClient, "spaceMember">,
  { spaceId, userId }: { spaceId: string; userId: string },
): Promise<boolean> {
  const owner = await db.spaceMember.findFirst({
    where: { spaceId, userId, role: "owner", member: { user: { deactivatedAt: null } } },
    select: { id: true },
  });
  return owner !== null;
}

export async function authenticateBrowserSyncToken(
  prisma: PrismaClient,
  rawToken: string,
): Promise<BrowserSyncAuthConnection | null> {
  const token = rawToken.trim();
  if (!token.startsWith(TOKEN_PREFIX) || token.length < 20) return null;
  const tokenHash = browserSyncTokenHash(token);
  return runAsSystem("authenticate browser sync extension token", async () => {
    const row = await prisma.browserSyncConnection.findUnique({
      where: { tokenHash },
      include: {
        space: {
          select: {
            id: true,
            name: true,
            pausedAt: true,
            deletingAt: true,
          },
        },
      },
    });
    if (!row || row.revokedAt || !row.space || row.space.pausedAt || row.space.deletingAt) {
      return null;
    }
    if (!(await isActiveSpaceOwner(prisma, row))) return null;
    return {
      id: row.id,
      spaceId: row.spaceId,
      spaceName: row.space.name,
      userId: row.userId,
      name: row.name,
      mode: toMode(row.mode),
      allowedHosts: row.allowedHosts,
      excludedHosts: row.excludedHosts,
      paused: row.paused,
      revision: row.revision,
      pairedAt: row.pairedAt,
      lastSyncedAt: row.lastSyncedAt,
      createdAt: row.createdAt,
    };
  });
}

async function openStoredSite(
  secrets: Pick<SecretStore, "load">,
  connectionId: string,
  row: { siteKey: string; origin: string; ciphertext: string },
  signal?: AbortSignal,
): Promise<BrowserSyncStoredSite | null> {
  const deterministicId = siteSecretRecordId(connectionId, row.siteKey);
  try {
    const plaintext = await secrets.load(row.ciphertext, { recordId: deterministicId, signal });
    const parsed = BrowserSyncStoredSiteSchema.safeParse(JSON.parse(plaintext));
    if (!parsed.success) return null;
    if (parsed.data.siteKey !== row.siteKey || parsed.data.origin !== row.origin) {
      getLogger().warn("browser sync site plaintext identity mismatch, skipping", {
        connectionId,
        siteKey: row.siteKey,
      });
      return null;
    }
    return parsed.data;
  } catch (error) {
    if (isPermanentDecryptFailure(error)) {
      getLogger().warn("browser sync site ciphertext unreadable, skipping", {
        connectionId,
        siteKey: row.siteKey,
      });
      return null;
    }
    throw error;
  }
}

export async function upsertBrowserSyncSites(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "put" | "load">,
  connection: BrowserSyncAuthConnection,
  sites: readonly BrowserSyncSitePayload[],
  signal?: AbortSignal,
): Promise<{ status: BrowserSyncStatus; accepted: number; skipped: number }> {
  if (connection.paused) {
    throw new ClientError("CONFLICT", "Browser sync is paused.");
  }
  const allowed: BrowserSyncSitePayload[] = [];
  let skipped = 0;
  for (const site of sites) {
    if (!isBrowserSyncHostAllowed(site.siteKey, connection)) {
      skipped += 1;
      continue;
    }
    // Drop cookies whose effective domain scope crosses any excluded host.
    const safeCookies = site.cookies.filter(
      (cookie) =>
        !cookieDomainCrossesExcluded(cookie.domain, connection.excludedHosts, cookie.hostOnly),
    );
    allowed.push({ ...site, cookies: safeCookies });
  }
  if (allowed.length === 0) {
    const status = await runAsSystem("read browser sync status", () =>
      readBrowserSyncStatus(prisma, connection.spaceId, true, connection.userId),
    );
    return { status, accepted: 0, skipped };
  }

  const existingRows = await runAsSystem("lookup browser sync site rows", () =>
    prisma.browserSyncSite.findMany({
      where: {
        connectionId: connection.id,
        siteKey: { in: allowed.map((site) => site.siteKey) },
      },
      select: { id: true, siteKey: true, origin: true, revision: true, ciphertext: true },
    }),
  );
  const existingBySite = new Map(existingRows.map((row) => [row.siteKey, row]));

  const ctx = secretContext(connection.spaceId, connection.userId, signal);

  async function sealSiteSnapshot(
    site: BrowserSyncSitePayload,
    existing:
      | { id: string; siteKey: string; origin: string; revision: number; ciphertext: string }
      | undefined,
  ) {
    let mergedLocalStorage = site.localStorage;
    let mergedIndexedDb = site.indexedDB;
    let storageComplete = site.storageComplete ?? true;

    // Cookie-only or truncated captures preserve prior storage ONLY for the exact same origin (scheme+host+port).
    const needsPriorStorage =
      mergedLocalStorage === undefined ||
      mergedIndexedDb === undefined ||
      site.storageComplete === false;
    if (needsPriorStorage && existing && existing.origin === site.origin) {
      const prior = await openStoredSite(secrets, connection.id, existing, signal);
      if (prior && prior.origin === site.origin) {
        if (mergedLocalStorage === undefined) mergedLocalStorage = prior.localStorage;
        if (mergedIndexedDb === undefined) mergedIndexedDb = prior.indexedDB;
        if (site.storageComplete === false && prior.storageComplete) {
          if (mergedLocalStorage.length === 0 && prior.localStorage.length > 0) {
            mergedLocalStorage = prior.localStorage;
          }
          if (mergedIndexedDb.length === 0 && prior.indexedDB.length > 0) {
            mergedIndexedDb = prior.indexedDB;
          }
        }
        storageComplete = site.storageComplete ?? prior.storageComplete;
      }
    }

    const finalLocalStorage = mergedLocalStorage ?? [];
    const finalIndexedDb = mergedIndexedDb ?? [];
    const serialized = JSON.stringify({
      siteKey: site.siteKey,
      origin: site.origin,
      cookies: site.cookies,
      localStorage: finalLocalStorage,
      indexedDB: finalIndexedDb,
      storageComplete,
    });
    if (Buffer.byteLength(serialized, "utf8") > MAX_SITE_PAYLOAD_BYTES) {
      throw new ClientError("BAD_REQUEST", `Synced state for ${site.siteKey} exceeds 600 KiB.`);
    }
    const aad = siteSecretRecordId(connection.id, site.siteKey);
    const sealed = await secrets.put(serialized, ctx, { recordId: aad });
    const idbRecordCount = finalIndexedDb.reduce(
      (sum, db) => sum + db.stores.reduce((s, store) => s + store.records.length, 0),
      0,
    );
    return {
      id: existing?.id ?? randomUUID(),
      site,
      siteKey: site.siteKey,
      origin: site.origin,
      cookies: site.cookies,
      needsPriorStorage,
      priorRevision: existing?.revision ?? null,
      ciphertext: sealed.ciphertext ?? sealed.ref,
      cookieCount: site.cookies.length,
      storageCount: finalLocalStorage.length + idbRecordCount,
    };
  }

  const prepared = await mapWithConcurrency(allowed, MAX_ENCRYPT_CONCURRENCY, (site) =>
    sealSiteSnapshot(site, existingBySite.get(site.siteKey)),
  );

  const writtenCount = await runAsSystem("store browser sync site snapshots", () =>
    prisma.$transaction(async (tx) => {
      // Lock the connection row to serialize policy changes, removals, limits, and revision bumps.
      const [fresh] = await tx.$queryRaw<LockedConnectionRow[]>`
        SELECT id, "userId", mode, "allowedHosts", "excludedHosts", paused, revision, "pairedAt", "revokedAt"
        FROM browser_sync_connections
        WHERE id = ${connection.id}
        FOR UPDATE
      `;
      if (!fresh || fresh.revokedAt) {
        throw new ClientError("UNAUTHORIZED", "Browser sync connection was revoked.");
      }
      if (fresh.paused) {
        throw new ClientError("CONFLICT", "Browser sync is paused.");
      }
      if (!(await isActiveSpaceOwner(tx, { spaceId: connection.spaceId, userId: fresh.userId }))) {
        throw new ClientError("UNAUTHORIZED", "Browser sync owner is no longer an active owner.");
      }

      const freshPolicy = {
        mode: toMode(fresh.mode),
        allowedHosts: fresh.allowedHosts,
        excludedHosts: fresh.excludedHosts,
      };
      const eligibleItems = prepared.filter((item) => {
        if (!isBrowserSyncHostAllowed(item.siteKey, freshPolicy)) return false;
        // If exclusions changed mid-flight so any cookie inside the sealed snapshot crosses an exclusion,
        // skip the stale upload rather than writing cookies for an excluded host.
        return item.cookies.every(
          (cookie) =>
            !cookieDomainCrossesExcluded(cookie.domain, freshPolicy.excludedHosts, cookie.hostOnly),
        );
      });
      if (eligibleItems.length === 0) return 0;

      const currentRows = await tx.browserSyncSite.findMany({
        where: { connectionId: fresh.id },
        select: { id: true, siteKey: true, origin: true, revision: true, ciphertext: true },
      });
      const currentByKey = new Map(currentRows.map((row) => [row.siteKey, row]));
      const netNew = eligibleItems.filter((item) => !currentByKey.has(item.siteKey)).length;
      if (currentByKey.size + netNew > MAX_SITES_PER_CONNECTION) {
        throw new ClientError(
          "BAD_REQUEST",
          `Browser sync stores at most ${MAX_SITES_PER_CONNECTION} sites.`,
        );
      }

      const nextRevision = fresh.revision + 1;
      const now = new Date();
      for (const candidate of eligibleItems) {
        let item = candidate;
        const latestRow = currentByKey.get(candidate.siteKey);
        // If a concurrent full upload updated this site while a cookie-only/partial upload was
        // being prepared, re-merge against the latest locked row so newer storage is never clobbered.
        if (
          candidate.needsPriorStorage &&
          (latestRow?.revision ?? null) !== candidate.priorRevision
        ) {
          item = await sealSiteSnapshot(candidate.site, latestRow);
        }
        await tx.browserSyncSite.upsert({
          where: {
            connectionId_siteKey: { connectionId: fresh.id, siteKey: item.siteKey },
          },
          create: {
            id: item.id,
            connectionId: fresh.id,
            spaceId: connection.spaceId,
            siteKey: item.siteKey,
            origin: item.origin,
            ciphertext: item.ciphertext,
            cookieCount: item.cookieCount,
            storageCount: item.storageCount,
            revision: nextRevision,
          },
          update: {
            origin: item.origin,
            ciphertext: item.ciphertext,
            cookieCount: item.cookieCount,
            storageCount: item.storageCount,
            revision: nextRevision,
          },
        });
      }
      await tx.browserSyncConnection.update({
        where: { id: fresh.id },
        data: {
          revision: nextRevision,
          lastSyncedAt: now,
          ...(fresh.pairedAt ? {} : { pairedAt: now }),
        },
      });
      return eligibleItems.length;
    }),
  );

  const totalSkipped = skipped + (prepared.length - writtenCount);
  const status = await runAsSystem("read browser sync status", () =>
    readBrowserSyncStatus(prisma, connection.spaceId, true, connection.userId),
  );
  return { status, accepted: writtenCount, skipped: totalSkipped };
}

/** Load and decrypt the active synced sites for a space so a computer can hydrate them via CDP. */
export async function loadBrowserSyncStateForSpace(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  spaceId: string,
  signal?: AbortSignal,
  expected?: { connectionId: string; userId: string },
): Promise<DecryptedBrowserSyncState | null> {
  const connection = await runAsSystem("load browser sync state for computer", () =>
    prisma.browserSyncConnection.findFirst({
      where: {
        spaceId,
        revokedAt: null,
        paused: false,
        ...(expected ? { id: expected.connectionId, userId: expected.userId } : {}),
      },
      include: {
        sites: {
          orderBy: { siteKey: "asc" },
          select: { id: true, siteKey: true, origin: true, ciphertext: true },
        },
      },
    }),
  );
  if (!connection) return null;
  const owner = await runAsSystem("verify browser sync owner membership", () =>
    prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId: connection.userId } },
      select: { role: true },
    }),
  );
  if (owner?.role !== "owner") return null;

  const policy = {
    mode: toMode(connection.mode),
    allowedHosts: connection.allowedHosts,
    excludedHosts: connection.excludedHosts,
  };
  const sites: BrowserSyncStoredSite[] = [];
  for (const row of connection.sites) {
    if (!isBrowserSyncHostAllowed(row.siteKey, policy)) continue;
    const opened = await openStoredSite(secrets, connection.id, row, signal);
    if (!opened) continue;
    const safeCookies = opened.cookies.filter(
      (cookie) =>
        !cookieDomainCrossesExcluded(cookie.domain, policy.excludedHosts, cookie.hostOnly),
    );
    sites.push({ ...opened, cookies: safeCookies });
  }
  return {
    connectionId: connection.id,
    userId: connection.userId,
    revision: connection.revision,
    sites,
  };
}
