import type { Auth } from "@rakazo/auth";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, requireMembershipStatus, SpacePausedError, spacePaused } from "@rakazo/db";
import { enrichLogContext, warnExpectedFailure } from "@rakazo/logging";
import type { Hono, MiddlewareHandler } from "hono";

import { noStore } from "../http/no-store.js";

export function preventSessionResponseCaching(app: Hono) {
  for (const path of ["/api/auth/*", "/rpc/*"]) {
    app.use(path, noStore);
  }
}

/**
 * No membership is no actor, which the RPC layer answers as 401. A database
 * failure, including the deployment-settings lookup, must stay a server error
 * so a blip does not look like a rejected session.
 */
export async function actorFromMembership<T>(membership: Promise<T>): Promise<T | null> {
  try {
    return await membership;
  } catch (error) {
    if (error instanceof IsolationError) return null;
    throw error;
  }
}

/** Who sent a request: its session, and the member it acts as in the Space it names. */
export function requestSessions({ auth, prisma }: { auth: Auth; prisma: PrismaClient }) {
  // Reading a session here can renew it. The browser must get the renewed cookie too,
  // or it keeps the one from sign-in and is signed out when that one expires.
  const renewedSessionCookies = new WeakMap<Request, string[]>();
  const readSession = async (request: Request, disableRefresh = false) => {
    const { headers, response } = await auth.api.getSession({
      headers: request.headers,
      returnHeaders: true,
      query: { disableRefresh },
    });
    // A native client signs in with a bearer token and keeps no cookie.
    const incomingCookieNames = new Set(
      (request.headers.get("cookie") ?? "").split(";").map((cookie) => cookie.trim().split("=")[0]),
    );
    const cookies = headers
      .getSetCookie()
      .filter((cookie) => incomingCookieNames.has(cookie.split("=")[0]));
    if (cookies.length > 0) renewedSessionCookies.set(request, cookies);
    return response;
  };
  const sendRenewedCookies: MiddlewareHandler = async (c, next) => {
    const request = c.req.raw;
    await next();
    for (const cookie of renewedSessionCookies.get(request) ??
      renewedSessionCookies.get(c.req.raw) ??
      []) {
      c.header("set-cookie", cookie, { append: true });
    }
  };
  const requestSession = async (
    request: Request,
    disableRefresh = false,
    spaceId = request.headers.get("x-rakazo-space-id"),
  ) => {
    // The bearer plugin turns a signed `Authorization: Bearer` into the session cookie.
    const session = await readSession(request, disableRefresh);
    if (!session?.user) return null;
    // A background request may outlive the browser account that started it.
    const expectedUserId = request.headers.get("x-rakazo-expected-user-id");
    if (expectedUserId !== null && expectedUserId !== session.user.id) return null;
    const membership = await actorFromMembership(
      requireMembershipStatus(prisma, session.user, spaceId, session.session),
    );
    const rawLabs = (session.user as { labs?: unknown }).labs;
    const userLabs = Array.isArray(rawLabs) ? (rawLabs as string[]) : undefined;
    return (
      membership && {
        actor: membership.actor,
        sessionId: session.session.id,
        spacePaused: membership.spacePaused,
        userLabs,
      }
    );
  };
  /**
   * Adds a member to the request's log context and answers its actor, or null for no member,
   * which is a 401. A paused Space answers 403, as its RPC procedures do.
   */
  const admit = async (member: { actor: Actor; spacePaused?: boolean } | null) => {
    if (!member) return null;
    const { actor } = member;
    enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
    if (member.spacePaused ?? (await spacePaused(prisma, actor.spaceId))) {
      const refusal = new SpacePausedError();
      warnExpectedFailure("session refused: space paused", refusal);
      throw refusal;
    }
    return actor;
  };
  /**
   * The signed-in member. A request the browser makes itself carries no Space header, so its
   * route may name the Space instead.
   */
  const sessionActor = async (request: Request, spaceId?: string | null) =>
    admit(await requestSession(request, false, spaceId ?? undefined));
  return { readSession, sendRenewedCookies, requestSession, sessionActor, admit };
}
