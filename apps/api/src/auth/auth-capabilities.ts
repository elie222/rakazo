import type { TransactionalEmailProvider } from "@autobots/adapter-kit";
import type { Auth } from "@autobots/auth";
import { publicSignInProviders } from "@autobots/auth";
import type { AuthCapabilities } from "@autobots/contracts";
import type { Db } from "@autobots/db";
import type { Hono } from "hono";
import type { AppEnv } from "../env.js";
import { nativePasskeys } from "../http/app-association.js";
import { mountFirstAccount } from "./first-account.js";
import { cacheFirstAccountAvailability, firstAccountAvailable } from "./first-account-link.js";

/** `GET /api/auth/capabilities`: the sign-in options this deployment offers. */
export function mountAuthCapabilities(
  app: Hono,
  {
    env,
    auth,
    email,
    prisma,
  }: {
    env: AppEnv;
    auth: Auth;
    email: TransactionalEmailProvider | undefined;
    prisma: Db;
  },
) {
  const setupAvailability = cacheFirstAccountAvailability(() => firstAccountAvailable(prisma));
  app.get("/api/auth/capabilities", async (c) => {
    const registrationOpen = env.desktopStackToken
      ? auth.registrationOpen(c.req.raw.headers)
      : undefined;
    return c.json({
      sso: env.oidc
        ? { name: env.oidc.name, availability: auth.ssoAvailability() ?? "checking" }
        : null,
      providers: publicSignInProviders(env.social, env.oidc),
      passwordAuth: env.passwordAuth !== false,
      passwordReset: env.passwordAuth !== false && Boolean(email),
      resetUrl:
        env.passwordAuth !== false && email ? new URL("/reset-password", env.webOrigin).href : null,
      emailCode: auth.emailCodeSignIn,
      registrationOpen: env.firstAccountSetup ? false : registrationOpen,
      firstAccountSetup: env.firstAccountSetup ? await setupAvailability.read() : undefined,
      passkeyRpId: auth.passkeyRpId,
      nativePasskeys: nativePasskeys(env, auth.passkeyRpId),
      demoAccount: env.demoAccount ?? null,
    } satisfies AuthCapabilities);
  });
  mountFirstAccount(app, { env, auth, prisma, onSetupClosed: setupAvailability.close });
}
