import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import {
  clearRunningSpaceBrowsers,
  createBrowserSyncConnection,
  disconnectBrowserSync,
  hydrateSyncedBrowserSession,
  readBrowserSyncStatus,
  removeBrowserSyncSite,
  updateBrowserSyncConnection,
} from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import { isSpaceOwner } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterContext } from "./context.js";

export async function hydrateComputerBrowserSync(
  deps: RouterContext["deps"],
  computer: ComputerRef,
  ctx: AdapterContext,
  botId: string,
): Promise<unknown> {
  // Let ClientError propagate so fail-closed revocation cleanup blocks computer access.
  return hydrateSyncedBrowserSession(
    {
      browserSyncEnabled: deps.env.browserSyncEnabled,
      prisma: deps.prisma,
      secrets: deps.secrets,
      sandbox: deps.sandbox,
    },
    computer,
    ctx,
    { botId },
  );
}

const BROWSER_SYNC_DISABLED = "Browser sync is disabled on this server.";
const OWNER_REQUIRED = "Only owners can manage Chrome session sync.";

function isLoopbackOrigin(raw: string): boolean {
  const parsed = URL.parse(raw);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/** Prefer webOrigin when apiUrl is a local loopback default on a reverse-proxied deployment. */
function publicBrowserSyncApiUrl(apiUrl: string | undefined, webOrigin: string): string {
  if (!apiUrl) return webOrigin;
  if (isLoopbackOrigin(apiUrl) && !isLoopbackOrigin(webOrigin)) return webOrigin;
  return apiUrl;
}

export function browserSyncRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const enabled = () => Boolean(deps.env.browserSyncEnabled);
  const requireEnabled = () => {
    if (!enabled()) throw new ClientError("FORBIDDEN", BROWSER_SYNC_DISABLED);
  };
  const requireOwner = async (actor: { spaceId: string; userId: string }) => {
    if (!(await isSpaceOwner(deps.prisma, actor))) {
      throw new ClientError("FORBIDDEN", OWNER_REQUIRED);
    }
  };
  const publish = (spaceId: string) =>
    deps.events.publishSpaceChange
      ? bestEffort(
          "publish browser sync change",
          deps.events.publishSpaceChange(spaceId, "browserSync"),
        )
      : Promise.resolve();

  return {
    browserSync: {
      status: authed.browserSync.status.handler(async ({ context }) => {
        if (!enabled()) return { enabled: false, connection: null, sites: [] };
        if (!(await isSpaceOwner(deps.prisma, context.actor))) {
          return { enabled: false, connection: null, sites: [] };
        }
        return readBrowserSyncStatus(
          deps.prisma,
          context.actor.spaceId,
          true,
          context.actor.userId,
        );
      }),
      connect: authed.browserSync.connect.handler(async ({ context, input }) => {
        requireEnabled();
        await requireOwner(context.actor);
        const apiUrl = publicBrowserSyncApiUrl(deps.env.apiUrl, deps.env.webOrigin);
        const result = await createBrowserSyncConnection(
          deps.prisma,
          context.actor,
          input ?? {},
          apiUrl,
        );
        await publish(context.actor.spaceId);
        return result;
      }),
      update: authed.browserSync.update.handler(async ({ context, input }) => {
        requireEnabled();
        await requireOwner(context.actor);
        const status = await updateBrowserSyncConnection(
          deps.prisma,
          context.actor.spaceId,
          input,
          context.actor.userId,
        );
        await publish(context.actor.spaceId);
        return status;
      }),
      removeSite: authed.browserSync.removeSite.handler(async ({ context, input }) => {
        requireEnabled();
        await requireOwner(context.actor);
        const status = await removeBrowserSyncSite(
          deps.prisma,
          context.actor.spaceId,
          input.siteKey,
          context.actor.userId,
        );
        await publish(context.actor.spaceId);
        return status;
      }),
      disconnect: authed.browserSync.disconnect.handler(async ({ context }) => {
        requireEnabled();
        await requireOwner(context.actor);
        await disconnectBrowserSync(deps.prisma, context.actor.spaceId);
        await bestEffort(
          "clear running browsers after disconnect",
          clearRunningSpaceBrowsers(
            { prisma: deps.prisma, sandbox: deps.sandbox },
            context.actor.spaceId,
          ),
        );
        await publish(context.actor.spaceId);
        return { ok: true as const };
      }),
    },
  };
}
