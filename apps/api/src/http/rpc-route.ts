import { getRouter, isProcedure, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { databaseOutage } from "@rakazo/db";
import { enrichLogContext } from "@rakazo/logging";
import type { Hono } from "hono";
import type { requestSessions } from "../auth/request-session.js";
import { isTrustedOrigin } from "../auth/trusted-origins.js";
import type { AppEnv } from "../env.js";
import type { createRouter } from "../router.js";
import {
  DATABASE_RETRY_AFTER_SECONDS,
  handleRpcError,
  requestHitDatabaseOutage,
} from "../rpc-errors.js";
import { clientBuildMiddleware, readDeployedWebBuild } from "./client-build.js";
import { rpcBodyLimit } from "./request-body-limit.js";

/** `/rpc/*`: every procedure, with the signed-in member it acts as. */
export function mountRpcRoute(
  app: Hono,
  router: ReturnType<typeof createRouter>,
  requestSession: ReturnType<typeof requestSessions>["requestSession"],
  env: Pick<AppEnv, "minimumClientBuilds" | "maxUploadSizeBytes"> &
    Parameters<typeof isTrustedOrigin>[1],
) {
  const rpc = new RPCHandler(router, {
    clientInterceptors: [onError((error, { path, signal }) => handleRpcError(error, path, signal))],
  });
  app.use("/rpc/*", async (c, next) => {
    const procedure = c.req.path.slice("/rpc/".length);
    if (isProcedure(getRouter(router, procedure.split("/")))) {
      enrichLogContext({ "rpc.procedure": procedure });
    }
    await next();
  });
  app.use(
    "/rpc/*",
    clientBuildMiddleware({
      webBuild: readDeployedWebBuild(),
      minimums: env.minimumClientBuilds ?? {},
    }),
  );
  const limitRpcBody = rpcBodyLimit(env.maxUploadSizeBytes);
  // Coalesce concurrent SSE stream auth rechecks for the same session+space within a short window
  // (shorter than SESSION_RECHECK_MS) so 2-3 open streams per client share one DB round-trip.
  const AUTH_RECHECK_CACHE_MS = 5_000;
  const authRecheckCache = new Map<string, { ok: boolean; expiresAt: number }>();
  const authRecheckInFlight = new Map<string, Promise<boolean>>();
  app.use("/rpc/*", async (c, next) => {
    if (crossSiteCookieRequest(c.req.raw, env)) {
      return c.json({ error: "Request origin is not allowed." }, 403);
    }
    const session = await requestSession(c.req.raw);
    const actor = session?.actor ?? null;
    const tooLarge = await limitRpcBody(c, actor !== null);
    if (tooLarge) return tooLarge;
    if (actor) {
      enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
    }
    const recheckKey =
      actor && session?.sessionId ? `${session.sessionId}:${actor.spaceId}` : undefined;
    const { matched, response } = await rpc.handle(c.req.raw, {
      prefix: "/rpc",
      context: {
        actor,
        spacePaused: session?.spacePaused,
        sessionId: session?.sessionId,
        browserSessionCookie: c.req.header("authorization") ? undefined : c.req.header("cookie"),
        nativeSessionId:
          c.req.header("origin") === "rakazo://" &&
          c.req.header("authorization")?.startsWith("Bearer ")
            ? session?.sessionId
            : undefined,
        signal: c.req.raw.signal,
        // Same user in the same space, so leaving the space also ends a stream.
        // A database failure rejects this check; only a missing membership is unauthorized.
        stillAuthorized: async () => {
          if (!actor) return false;
          const now = Date.now();
          if (recheckKey) {
            const cached = authRecheckCache.get(recheckKey);
            if (cached && cached.expiresAt > now) return cached.ok;
            const inFlight = authRecheckInFlight.get(recheckKey);
            if (inFlight) return inFlight;
          }
          const check = (async () => {
            const current = (await requestSession(c.req.raw, true))?.actor;
            const ok = Boolean(
              current?.userId === actor.userId && current.spaceId === actor.spaceId,
            );
            if (recheckKey) {
              if (authRecheckCache.size > 10_000) authRecheckCache.clear();
              authRecheckCache.set(recheckKey, {
                ok,
                expiresAt: Date.now() + AUTH_RECHECK_CACHE_MS,
              });
            }
            return ok;
          })();
          if (recheckKey) {
            authRecheckInFlight.set(recheckKey, check);
            void check.finally(() => authRecheckInFlight.delete(recheckKey));
          }
          return check;
        },
      },
    });
    if (!matched) return next();
    const reply = c.newResponse(response.body, response);
    if (requestHitDatabaseOutage())
      reply.headers.set("Retry-After", String(DATABASE_RETRY_AFTER_SECONDS));
    // A signed-in request that went through reached the database, so any outage is over.
    else if (actor && reply.status < 500) databaseOutage.succeeded();
    return reply;
  });
}

/** Sends the browser's cookies and no bearer token, so another page may have started it. */
export function cookieAuthenticated(request: Request): boolean {
  if (!request.headers.has("cookie")) return false;
  return !request.headers.get("authorization")?.startsWith("Bearer ");
}

/**
 * SameSite=Lax still sends cookies on a form post from a sibling subdomain, and the RPC
 * handler reads form bodies as full input, so a cookie request must come from a trusted page.
 */
export function crossSiteCookieRequest(
  request: Request,
  env: Parameters<typeof isTrustedOrigin>[1],
): boolean {
  if (!cookieAuthenticated(request)) return false;
  const origin = request.headers.get("origin");
  return origin !== null && !isTrustedOrigin(origin, env);
}

/**
 * `crossSiteCookieRequest`, and also a GET that a navigation or an embedded element started on
 * another site. A browser sends no Origin on those, so the Fetch Metadata header says where the
 * request began: `cross-site` and `same-site` are refused unless a trusted page's Origin came with
 * the request. An untrusted Origin is already refused by `crossSiteCookieRequest`.
 */
export function crossSiteCookieGet(
  request: Request,
  env: Parameters<typeof isTrustedOrigin>[1],
): boolean {
  if (crossSiteCookieRequest(request, env)) return true;
  if (!cookieAuthenticated(request)) return false;
  const site = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  return (site === "cross-site" || site === "same-site") && request.headers.get("origin") === null;
}
