import type {
  AdapterContext,
  ComputerRef,
  PageBrowserCommand,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { BrowserSyncStoredSite } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { toComputerRef } from "../computers/screens/computer-support.js";
import { loadBrowserSyncStateForSpace } from "./browser-sync-store.js";

const MAX_HYDRATED_CACHE_ENTRIES = 500;
/** Leave generous headroom beneath the 1 MiB supervisor request body cap. */
const MAX_HYDRATE_BATCH_BYTES = 600 * 1024;
/** Cap origins per CDP hydration request so a batch stays comfortably under the 25s helper timeout. */
const MAX_HYDRATE_BATCH_ORIGINS = 8;
const hydratedRevisions = new Map<string, string>();
const profileLocks = new Map<string, Promise<unknown>>();

function withProfileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = profileLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.finally(() => {
    if (profileLocks.get(key) === settled) profileLocks.delete(key);
  });
  profileLocks.set(key, settled);
  return next;
}

function buildProfileCacheKey(
  computerId: string,
  providerRef: string | undefined,
  botId: string | undefined,
  instanceStamp: string,
): string {
  return [computerId, providerRef ?? "", botId ?? "", instanceStamp].join(":");
}

function rememberHydrated(cacheKey: string, marker: string): void {
  if (hydratedRevisions.has(cacheKey)) hydratedRevisions.delete(cacheKey);
  hydratedRevisions.set(cacheKey, marker);
  if (hydratedRevisions.size > MAX_HYDRATED_CACHE_ENTRIES) {
    const oldest = hydratedRevisions.keys().next().value;
    if (oldest !== undefined) hydratedRevisions.delete(oldest);
  }
}

export function clearBrowserSyncHydrationCache(): void {
  hydratedRevisions.clear();
}

function chunkSites(sites: readonly BrowserSyncStoredSite[]): BrowserSyncStoredSite[][] {
  if (sites.length === 0) return [];
  const batches: BrowserSyncStoredSite[][] = [];
  let current: BrowserSyncStoredSite[] = [];
  let currentBytes = 0;
  for (const site of sites) {
    const size = Buffer.byteLength(JSON.stringify(site), "utf8");
    if (
      current.length > 0 &&
      (current.length >= MAX_HYDRATE_BATCH_ORIGINS || currentBytes + size > MAX_HYDRATE_BATCH_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(site);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

interface ComputerHydrationInfo {
  exists: boolean;
  computerId: string;
  allowed: boolean;
  instanceStamp: string;
}

/**
 * Resolve the Computer row for `computerRef` (note: production `toComputerRef` sets
 * `ComputerRef.id = providerRef` and `ComputerRef.botId = homeKey`) and check whether it is
 * strictly isolated to `connectionUserId`:
 *
 * - Missing Computer row -> fail closed (`allowed: false`).
 * - Team Computer (`scope === "team"`) -> NEVER allowed (`allowed: false`).
 * - Member Computer (`scope === "member"`) -> allowed only for `computer.userId === connectionUserId`.
 * - Dedicated Computer (`scope === "dedicated"`) -> allowed only when owned by `connectionUserId`
 *   in a single-member Space.
 */
async function inspectComputerEligibility(
  prisma: PrismaClient,
  computerRef: ComputerRef,
  spaceId: string,
  connectionUserId: string | null,
): Promise<ComputerHydrationInfo> {
  const lookups: Array<Record<string, string>> = [];
  if (computerRef.providerRef) lookups.push({ providerRef: computerRef.providerRef });
  if (computerRef.botId) lookups.push({ homeKey: computerRef.botId });
  if (computerRef.id) lookups.push({ id: computerRef.id });
  if (lookups.length === 0) {
    return { exists: false, computerId: "", allowed: false, instanceStamp: "" };
  }
  const computer = await runAsSystem("check computer ownership for browser sync", () =>
    prisma.computer.findFirst({
      where: { spaceId, OR: lookups },
      select: {
        id: true,
        spaceId: true,
        scope: true,
        userId: true,
        runningSince: true,
        screenGeneration: true,
        homeRevision: true,
        space: {
          select: {
            memberships: {
              select: { userId: true },
              take: 2,
            },
          },
        },
      },
    }),
  );
  if (!computer || computer.spaceId !== spaceId) {
    return { exists: false, computerId: "", allowed: false, instanceStamp: "" };
  }
  const instanceStamp = [
    computer.runningSince ? String(computer.runningSince.getTime()) : "",
    String(computer.screenGeneration),
    computer.homeRevision,
  ].join(":");
  if (!connectionUserId) {
    return { exists: true, computerId: computer.id, allowed: false, instanceStamp };
  }
  if (computer.scope === "member") {
    return {
      exists: true,
      computerId: computer.id,
      allowed: computer.userId === connectionUserId,
      instanceStamp,
    };
  }
  if (computer.scope === "dedicated") {
    const hasOtherMembers = computer.space.memberships.some((m) => m.userId !== connectionUserId);
    return {
      exists: true,
      computerId: computer.id,
      allowed: computer.userId === connectionUserId && !hasOtherMembers,
      instanceStamp,
    };
  }
  // Never hydrate personal Chrome sessions into shared Team Computers.
  return { exists: true, computerId: computer.id, allowed: false, instanceStamp };
}

async function ensureComputerCleared(
  sandbox: Pick<SandboxProvider, "pageBrowser">,
  computer: ComputerRef,
  context: AdapterContext,
  cacheKey: string,
  clearMarker: string,
  connectionId: string,
  revision: number,
): Promise<void> {
  if (!sandbox.pageBrowser) return;
  if (hydratedRevisions.get(cacheKey) === clearMarker) return;
  let result: Awaited<ReturnType<NonNullable<SandboxProvider["pageBrowser"]>>>;
  try {
    result = await sandbox.pageBrowser(
      computer,
      {
        command: "hydrate_session",
        connectionId,
        revision,
        clearAll: true,
        keepOrigins: [],
        sites: [],
      },
      context,
    );
  } catch (error) {
    context.signal.throwIfAborted();
    getLogger().warn("browser sync clear failed", {
      computerId: computer.id,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    throw new ClientError(
      "SERVICE_UNAVAILABLE",
      "Could not clear revoked Chrome sessions from this computer before use.",
    );
  }
  if (!result?.ok || result.cleanupFailed || result.warnings?.length) {
    getLogger().warn("browser sync clear incomplete", {
      computerId: computer.id,
      error: result?.error,
      warnings: result?.warnings,
    });
    throw new ClientError(
      "SERVICE_UNAVAILABLE",
      "Could not clear revoked Chrome sessions from this computer before use.",
    );
  }
  rememberHydrated(cacheKey, clearMarker);
}

/**
 * Proactively clear synced Chrome origins from every currently running computer/bot profile in
 * `spaceId` (called on disconnect or member departure so revocation does not wait for the next
 * browser tool call).
 */
export async function clearRunningSpaceBrowsers(
  deps: {
    prisma: PrismaClient;
    sandbox?: Pick<SandboxProvider, "pageBrowser">;
  },
  spaceId: string,
): Promise<void> {
  if (!deps.sandbox?.pageBrowser) return;
  const running = await runAsSystem("find running computers to clear browser sync", () =>
    deps.prisma.computer.findMany({
      where: { spaceId, state: "running", providerRef: { not: null } },
      select: {
        id: true,
        userId: true,
        homeKey: true,
        kind: true,
        providerRef: true,
        runningSince: true,
        screenGeneration: true,
        homeRevision: true,
        bots: { select: { id: true } },
      },
    }),
  );
  if (running.length === 0) return;
  const pageBrowser = deps.sandbox.pageBrowser;
  await Promise.all(
    running.map(async (comp) => {
      if (!comp.providerRef) return;
      const ref = toComputerRef({
        homeKey: comp.homeKey,
        kind: comp.kind,
        providerRef: comp.providerRef,
      });
      const instanceStamp = [
        comp.runningSince ? String(comp.runningSince.getTime()) : "",
        String(comp.screenGeneration),
        comp.homeRevision,
      ].join(":");
      const targetBotIds: Array<string | undefined> =
        comp.bots.length > 0 ? comp.bots.map((b) => b.id) : [undefined];
      for (const botId of targetBotIds) {
        const cacheKey = buildProfileCacheKey(comp.id, ref.providerRef, botId, instanceStamp);
        await withProfileLock(cacheKey, async () => {
          try {
            const res = await pageBrowser(
              ref,
              {
                command: "hydrate_session",
                connectionId: "revoked",
                revision: 0,
                clearAll: true,
                keepOrigins: [],
                sites: [],
              },
              {
                spaceId,
                userId: comp.userId,
                ...(botId ? { botId } : {}),
                operationId: `clear-browser-sync:${comp.id}:${botId ?? "default"}`,
                traceId: `clear-browser-sync:${comp.id}`,
                signal: AbortSignal.timeout(10_000),
              },
            );
            hydratedRevisions.delete(cacheKey);
            if (!res?.ok || res.cleanupFailed || res.warnings?.length) {
              getLogger().warn("proactive browser sync clear incomplete", {
                computerId: comp.id,
                botId,
                error: res?.error,
                warnings: res?.warnings,
              });
            }
          } catch (error) {
            getLogger().warn("proactive browser sync clear failed", {
              computerId: comp.id,
              botId,
              errorName: error instanceof Error ? error.name : typeof error,
            });
          }
        });
      }
    }),
  );
}

/**
 * Hydrate the active Chrome browser-sync sessions for `context.spaceId` into the computer's live
 * Chromium profile over CDP, when enabled and newer than the revision already applied.
 *
 * Fail-closed cleanup: whenever the space has any historical browser-sync connection and sync is
 * currently disabled, disconnected, paused, emptied, demoted, or the computer is ineligible
 * (e.g. a second member joined), this reconciles against Chromium's persisted manifest on disk and
 * clears revoked origins before permitting computer access.
 */
export async function hydrateSyncedBrowserSession(
  deps: {
    browserSyncEnabled?: boolean;
    prisma?: PrismaClient;
    secrets?: Pick<SecretStore, "load">;
    sandbox?: Pick<SandboxProvider, "pageBrowser">;
  },
  computer: ComputerRef,
  context: AdapterContext,
  options: { botId?: string; force?: boolean } = {},
): Promise<{ hydrated: boolean; skipped?: boolean; revision?: number }> {
  const pageBrowser = deps.sandbox?.pageBrowser;
  const prisma = deps.prisma;
  if (!pageBrowser || !prisma?.browserSyncConnection) {
    return { hydrated: false };
  }
  const sandbox = { pageBrowser };

  // Fast indexed check: if this space has never configured browser sync, do zero work.
  const anyHistory = await runAsSystem("check browser sync history", () =>
    prisma.browserSyncConnection.findFirst({
      where: { spaceId: context.spaceId },
      select: { id: true },
    }),
  );
  if (!anyHistory) {
    return { hydrated: false };
  }

  const eligibility = await inspectComputerEligibility(prisma, computer, context.spaceId, null);
  const cacheKey = buildProfileCacheKey(
    eligibility.computerId || computer.id,
    computer.providerRef,
    options.botId ?? context.botId,
    eligibility.instanceStamp,
  );

  // Serialize hydration, post-checks, cleanup, and cache updates per browser profile so
  // overlapping requests can never erase a newer revision or cache stale state.
  return withProfileLock(cacheKey, async () => {
    // Re-read current active state inside the lock so queued callers see the latest revision.
    const lockedActive = deps.browserSyncEnabled
      ? await runAsSystem("check browser sync revision", () =>
          prisma.browserSyncConnection.findFirst({
            where: { spaceId: context.spaceId, revokedAt: null, paused: false },
            select: {
              id: true,
              userId: true,
              revision: true,
              _count: { select: { sites: true } },
            },
          }),
        )
      : null;
    const lockedEligibility = await inspectComputerEligibility(
      prisma,
      computer,
      context.spaceId,
      lockedActive?.userId ?? null,
    );

    // Reconcile and clear any previously hydrated sessions when sync is off, revoked, paused,
    // empty, or the computer is no longer eligible (e.g. a Team Computer or a space that gained
    // members).
    if (
      !deps.browserSyncEnabled ||
      !deps.secrets ||
      !lockedActive ||
      lockedActive._count.sites === 0
    ) {
      if (lockedEligibility.exists) {
        const clearMarker = lockedActive
          ? `${lockedActive.id}:${lockedActive.revision}:empty`
          : "cleared";
        await ensureComputerCleared(
          sandbox,
          computer,
          context,
          cacheKey,
          clearMarker,
          lockedActive?.id ?? "cleared",
          lockedActive?.revision ?? 0,
        );
      }
      return { hydrated: false };
    }

    if (!lockedEligibility.allowed) {
      if (lockedEligibility.exists) {
        await ensureComputerCleared(
          sandbox,
          computer,
          context,
          cacheKey,
          `ineligible:${lockedActive.id}:${lockedActive.revision}`,
          lockedActive.id,
          lockedActive.revision,
        );
      }
      return { hydrated: false };
    }

    const marker = `${lockedActive.id}:${lockedActive.revision}`;
    if (!options.force && hydratedRevisions.get(cacheKey) === marker) {
      return { hydrated: false, skipped: true, revision: lockedActive.revision };
    }

    // Pin reload to the exact connection + owner whose eligibility was just verified so a
    // concurrent replacement by another owner can never hydrate into this owner's computer.
    const state = await loadBrowserSyncStateForSpace(
      prisma,
      deps.secrets,
      context.spaceId,
      context.signal,
      { connectionId: lockedActive.id, userId: lockedActive.userId },
    );
    if (!state) {
      // Owner was demoted or connection replaced/paused/revoked between checks: clear fail-closed.
      await ensureComputerCleared(
        sandbox,
        computer,
        context,
        cacheKey,
        `revoked:${lockedActive.id}:${lockedActive.revision}`,
        lockedActive.id,
        lockedActive.revision,
      );
      return { hydrated: false };
    }

    const latestMarker = `${state.connectionId}:${state.revision}`;
    const keepOrigins = state.sites.map((site) => site.origin);
    const batches = chunkSites(state.sites);
    try {
      let anyWarnings = false;
      if (batches.length === 0) {
        await ensureComputerCleared(
          sandbox,
          computer,
          context,
          cacheKey,
          `${state.connectionId}:${state.revision}:empty`,
          state.connectionId,
          state.revision,
        );
        return { hydrated: false };
      }
      for (let i = 0; i < batches.length; i += 1) {
        const isFirst = i === 0;
        const command: Extract<PageBrowserCommand, { command: "hydrate_session" }> = {
          command: "hydrate_session",
          connectionId: state.connectionId,
          revision: state.revision,
          force: options.force || batches.length > 1,
          // Prune removed origins on the first batch so later batch failures never leave them usable.
          ...(isFirst ? { keepOrigins } : {}),
          sites: batches[i]!,
        };
        const result = await sandbox.pageBrowser(computer, command, context);
        if (!result?.ok || result.cleanupFailed) {
          getLogger().warn("browser sync hydration declined by computer", {
            computerId: lockedEligibility.computerId,
            error: result?.error,
          });
          // Fail closed whenever reconciliation fails so revoked or logged-out sessions never
          // remain usable in Chromium.
          throw new ClientError(
            "SERVICE_UNAVAILABLE",
            "Could not reconcile Chrome sessions on this computer before use.",
          );
        }
        if (result.warnings?.length) anyWarnings = true;
      }
      // Re-verify active connection, revision, and eligibility after hydration:
      // - If revoked, paused, emptied, replaced, or computer became ineligible: clear Chromium.
      // - If only a newer revision of the SAME active connection arrived concurrently: do NOT
      //   clear (another process may already have applied it); fail closed so the caller retries.
      const [latestActive, postEligibility] = await Promise.all([
        runAsSystem("reverify browser sync revision after hydration", () =>
          prisma.browserSyncConnection.findFirst({
            where: { spaceId: context.spaceId, revokedAt: null, paused: false },
            select: {
              id: true,
              userId: true,
              revision: true,
              _count: { select: { sites: true } },
            },
          }),
        ),
        inspectComputerEligibility(prisma, computer, context.spaceId, lockedActive.userId),
      ]);
      const stillSameActiveConnection =
        latestActive &&
        latestActive._count.sites > 0 &&
        latestActive.id === state.connectionId &&
        latestActive.userId === lockedActive.userId &&
        postEligibility.allowed;
      if (!stillSameActiveConnection) {
        await ensureComputerCleared(
          sandbox,
          computer,
          context,
          cacheKey,
          `revoked:${state.connectionId}:${state.revision}:${Date.now()}`,
          state.connectionId,
          state.revision,
        );
        return { hydrated: false };
      }
      if (latestActive.revision !== state.revision) {
        hydratedRevisions.delete(cacheKey);
        throw new ClientError(
          "SERVICE_UNAVAILABLE",
          "Chrome session sync updated while preparing this computer; please retry.",
        );
      }
      if (!anyWarnings) {
        rememberHydrated(cacheKey, latestMarker);
      }
      return { hydrated: true, revision: state.revision };
    } catch (error) {
      if (error instanceof ClientError) throw error;
      context.signal.throwIfAborted();
      getLogger().warn("browser sync hydration failed", {
        computerId: lockedEligibility.computerId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      throw new ClientError(
        "SERVICE_UNAVAILABLE",
        "Could not reconcile Chrome sessions on this computer before use.",
      );
    }
  });
}
