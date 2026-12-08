import type { GenericEndpointContext } from "@better-auth/core";
import { MAX_SIGNED_IN_ACCOUNTS } from "@rakazo/contracts";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  sessionMiddleware,
} from "better-auth/api";
import { expireCookie, parseCookies, setSessionCookie } from "better-auth/cookies";
import { signedBearer } from "./account-security.js";

/** Ids become part of a cookie name, so anything else is never remembered. */
const COOKIE_SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

type SignedIn = { session: { token: string }; user: { id: string } };

function cookiePrefix(ctx: GenericEndpointContext): string {
  return `${ctx.context.authCookies.sessionToken.name}_account-`;
}

/** The sessions this browser keeps for switching, one signed cookie per account. */
async function rememberedSessions(ctx: GenericEndpointContext) {
  const prefix = cookiePrefix(ctx);
  const names = [...parseCookies(ctx.headers?.get("cookie") ?? "").keys()].filter((name) =>
    name.startsWith(prefix),
  );
  const entries = await Promise.all(
    names.map(async (name) => ({
      name,
      userId: name.slice(prefix.length),
      token: await ctx.getSignedCookie(name, ctx.context.secret),
    })),
  );
  return entries.filter(
    (entry): entry is { name: string; userId: string; token: string } =>
      typeof entry.token === "string" && entry.token !== "",
  );
}

/**
 * The kept sessions that still work, most recently used first. Each lookup goes through the
 * server's own session checks; a cookie whose session ended is dropped.
 */
async function liveSessions(ctx: GenericEndpointContext) {
  const live = [];
  for (const entry of await rememberedSessions(ctx)) {
    const found = await ctx.context.internalAdapter.findSession(entry.token);
    if (!found || found.user.id !== entry.userId || found.session.expiresAt <= new Date()) {
      forget(ctx, entry.name);
      continue;
    }
    live.push({ ...entry, found });
  }
  return live.sort(
    (left, right) =>
      new Date(right.found.session.updatedAt).getTime() -
      new Date(left.found.session.updatedAt).getTime(),
  );
}

/**
 * Keeps `signedIn` switchable. `leaving` marks the account the browser is moving away from as just
 * used, so the account named as used longest ago is the one a full browser signs out.
 */
async function remember(
  ctx: GenericEndpointContext,
  signedIn: SignedIn,
  leaving = false,
): Promise<void> {
  const userId = signedIn.user.id;
  if (!COOKIE_SAFE_ID.test(userId)) return;
  if (leaving)
    await ctx.context.internalAdapter.updateSession(signedIn.session.token, {
      updatedAt: new Date(),
    });
  const others = (await liveSessions(ctx)).filter((entry) => entry.userId !== userId);
  // When full, the account used longest ago is signed out of this browser; the menu says so first.
  for (const dropped of others.slice(MAX_SIGNED_IN_ACCOUNTS - 1)) {
    forget(ctx, dropped.name);
    await ctx.context.internalAdapter.deleteSession(dropped.token);
  }
  await ctx.setSignedCookie(
    `${cookiePrefix(ctx)}${userId}`,
    signedIn.session.token,
    ctx.context.secret,
    ctx.context.authCookies.sessionToken.attributes,
  );
}

/** Signs this browser out of every kept account but `keepUserId`'s, whose cookie is replaced. */
async function endRemembered(ctx: GenericEndpointContext, keepUserId?: string): Promise<void> {
  const remembered = await rememberedSessions(ctx);
  for (const entry of remembered) forget(ctx, entry.name);
  await Promise.all(
    remembered
      .filter((entry) => entry.userId !== keepUserId)
      .map((entry) => ctx.context.internalAdapter.deleteSession(entry.token)),
  );
}

function forget(ctx: GenericEndpointContext, name: string): void {
  expireCookie(ctx, { name, attributes: ctx.context.authCookies.sessionToken.attributes });
}

/**
 * Lets one browser stay signed in to several accounts and move between them, as a mail app does.
 * Each sign-in is kept in its own cookie keyed by account; switching makes that session the
 * browser's session. Session tokens never reach the page, and every lookup goes through the
 * server's own session checks, so a deactivated or unadmitted account cannot be switched into.
 * Logging out ends every account the browser holds.
 */
export function accountSwitching(): BetterAuthPlugin {
  return {
    id: "account-switching",
    endpoints: {
      listSwitchableAccounts: createAuthEndpoint(
        "/account-switching/accounts",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => {
          const current = ctx.context.session.user.id;
          const accounts = (await liveSessions(ctx))
            .filter((entry) => entry.userId !== current)
            .map(({ found: { user } }) => ({
              id: user.id,
              name: user.name,
              email: user.email,
              image: user.image ?? null,
            }));
          return ctx.json(accounts);
        },
      ),
      switchAccount: createAuthEndpoint(
        "/account-switching/switch",
        // Only from a signed-in page: a browser that shows sign-in cannot reach the accounts kept.
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const { userId } = (ctx.body ?? {}) as { userId?: unknown };
          const entry = (await liveSessions(ctx)).find((live) => live.userId === userId);
          if (!entry)
            throw new APIError("UNAUTHORIZED", {
              code: "ACCOUNT_SIGNED_OUT",
              message: "Sign in to this account again",
            });
          // The account left stays one switch away: its kept cookie may predate its last refresh.
          await remember(ctx, ctx.context.session, true);
          await setSessionCookie(ctx, entry.found);
          return ctx.json({ success: true });
        },
      ),
      /** Before adding an account: a sign-in made before switching existed is kept too. */
      rememberCurrentAccount: createAuthEndpoint(
        "/account-switching/remember",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          await remember(ctx, ctx.context.session, true);
          return ctx.json({ success: true });
        },
      ),
    },
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const signedIn = ctx.context.newSession;
            const sessionCookie = ctx.context.authCookies.sessionToken.name;
            if (
              !signedIn ||
              !ctx.context.responseHeaders?.get("set-cookie")?.includes(sessionCookie)
            )
              return;
            // Signing in from a signed-out browser starts afresh: accounts left behind when the
            // last session ended (expired, revoked, deleted) are signed out, not offered to whoever
            // signs in next. Adding an account happens from a signed-in page and keeps them.
            // A route that required a session (changing the password replaces it) was signed in
            // even though its old session is gone by now.
            const before = await ctx.getSignedCookie(sessionCookie, ctx.context.secret);
            const wasSignedIn =
              Boolean(ctx.context.session) ||
              (before
                ? ((await ctx.context.internalAdapter.findSession(before))?.session.expiresAt ??
                    0) > new Date()
                : false);
            if (!wasSignedIn) await endRemembered(ctx, signedIn.user.id);
            await remember(ctx, signedIn);
          }),
        },
        {
          matcher: (ctx) => ctx.path === "/sign-out",
          handler: createAuthMiddleware(async (ctx) => {
            // A signed bearer token signs out only its own session, never another account's cookies.
            const bearer = await signedBearer.hooks.before[0]!.handler({
              ...ctx,
              returnHeaders: false,
            });
            if (bearer?.context.headers) {
              ctx.context.responseHeaders?.delete("set-cookie");
              return;
            }
            await endRemembered(ctx);
          }),
        },
      ],
    },
  };
}
