import { createHmac } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { WatchCallCredential } from "@rakazo/contracts/voice-live";
import { VOICE_LIVE_WATCH_PATH } from "@rakazo/contracts/voice-live";
import { secretEquals } from "@rakazo/core/node/secret-equals";
import type { PrismaClient } from "@rakazo/db";
import { requireMembershipStatus, runAsSystem } from "@rakazo/db";
import type { Hono } from "hono";
import { z } from "zod";
import { noStore } from "../http/no-store.js";
import { crossSiteCookieRequest } from "../http/rpc-route.js";
import type { requestSessions } from "./request-session.js";
import { actorFromMembership } from "./request-session.js";
import type { isTrustedOrigin } from "./trusted-origins.js";

const PREFIX = "rakazo_watch_";
const LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

const Claims = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1),
  userId: z.string().min(1),
  spaceId: z.string().min(1),
  expiresAt: z.number(),
});
type Claims = z.infer<typeof Claims>;

/**
 * What a watch opens live calls with when its phone is out of reach. It is signed rather than
 * stored, and names the phone's sign-in without being able to act as it: it is worth nothing
 * once that sign-in ends, and only `/api/voice/live` takes it.
 */
export function watchCallAccess(deps: {
  prisma: PrismaClient;
  authSecret: string;
  sessions: Pick<ReturnType<typeof requestSessions>, "admit" | "requestSession" | "sessionActor">;
}) {
  const { prisma, sessions } = deps;
  const key = createHmac("sha256", deps.authSecret).update("rakazo:watch-live-call:v1").digest();
  const sign = (payload: string) => createHmac("sha256", key).update(payload).digest();

  const read = (credential: string): Claims | null => {
    const [payload, signature, extra] = credential.split(".");
    if (!payload || !signature || extra !== undefined) return null;
    const given = Buffer.from(signature, "base64url");
    const expected = sign(payload);
    if (!secretEquals(given, expected)) return null;
    const claims = Claims.parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
    return claims.expiresAt > Date.now() ? claims : null;
  };

  const watchActor = async (credential: string): Promise<Actor | null> => {
    const claims = read(credential);
    if (!claims) return null;
    const session = await runAsSystem("check the sign-in behind a watch call", () =>
      prisma.session.findFirst({
        where: {
          id: claims.sessionId,
          userId: claims.userId,
          expiresAt: { gt: new Date() },
          user: { deactivatedAt: null },
        },
        select: { id: true, user: { select: { id: true, email: true } } },
      }),
    );
    if (!session) return null;
    return sessions.admit(
      await actorFromMembership(
        requireMembershipStatus(prisma, session.user, claims.spaceId, session),
      ),
    );
  };

  return {
    /** The credential for the Space the phone has open; null without an ordinary sign-in. */
    issue: async (request: Request): Promise<WatchCallCredential | null> => {
      const signedIn = await sessions.requestSession(request);
      const actor = await sessions.admit(signedIn);
      if (!signedIn || !actor) return null;
      const claims: Claims = {
        v: 1,
        sessionId: signedIn.sessionId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        expiresAt: Date.now() + LIFETIME_MS,
      };
      const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
      return {
        credential: `${PREFIX}${payload}.${sign(payload).toString("base64url")}`,
        expiresAt: new Date(claims.expiresAt).toISOString(),
      };
    },
    /** Who opens a live call: a watch, or anyone signed in. A refused watch is not tried as both. */
    callActor: async (request: Request): Promise<Actor | null> => {
      const bearer = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!bearer?.startsWith(PREFIX)) return sessions.sessionActor(request);
      // Control of a computer's screen is more than a call.
      if (new URL(request.url).searchParams.has("screen")) return null;
      return watchActor(bearer.slice(PREFIX.length));
    },
  };
}

export function mountWatchCallRoute(
  app: Hono,
  access: Pick<ReturnType<typeof watchCallAccess>, "issue">,
  env: Parameters<typeof isTrustedOrigin>[1],
) {
  app.post(VOICE_LIVE_WATCH_PATH, noStore, async (c) => {
    if (crossSiteCookieRequest(c.req.raw, env)) {
      return c.json({ error: "Request origin is not allowed." }, 403);
    }
    const issued = await access.issue(c.req.raw);
    return issued ? c.json(issued) : c.json({ error: "Unauthorized" }, 401);
  });
}
