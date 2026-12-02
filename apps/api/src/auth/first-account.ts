import { randomUUID } from "node:crypto";
import type { Auth } from "@rakazo/auth";
import { checkBreachedPassword } from "@rakazo/auth";
import { isMessagingEmail, MAX_PASSWORD_LENGTH } from "@rakazo/core";
import type { Db } from "@rakazo/db";
import { bootstrapUserSpace, recordSecurityEvent, runAsSystem } from "@rakazo/db";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env.js";
import { validFirstAccountToken } from "./first-account-link.js";

const firstAccountInput = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
  password: z.string().min(16).max(MAX_PASSWORD_LENGTH),
  token: z.string().max(60),
});

export async function firstAccountAvailable(prisma: Db): Promise<boolean> {
  return runAsSystem("check whether first-account setup is available", async () => {
    const settings = await prisma.deploymentSettings.findUniqueOrThrow({
      where: { id: "default" },
      select: { firstAccountCreatedAt: true },
    });
    return (
      !settings.firstAccountCreatedAt && !(await prisma.user.findFirst({ select: { id: true } }))
    );
  });
}

export function mountFirstAccount(
  app: Hono,
  { env, auth, prisma }: { env: AppEnv; auth: Auth; prisma: Db },
) {
  if (!env.firstAccountSetup) return;

  app.post("/api/auth/first-account", async (c) => {
    if (c.req.header("origin") !== new URL(env.webOrigin).origin) return c.body(null, 403);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return c.body(null, 400);
    }
    const parsed = firstAccountInput.safeParse(body);
    if (!parsed.success) return c.body(null, 400);

    const { token, email, password } = parsed.data;
    if (!validFirstAccountToken(env.authSecret, token)) return c.body(null, 403);
    if (!(await firstAccountAvailable(prisma))) return c.body(null, 409);
    if (isMessagingEmail(email)) return c.json({ code: "EMAIL_NOT_AVAILABLE" }, 400);

    const context = await auth.$context;
    if (env.breachedPasswordCheck && (await checkBreachedPassword(password, context.logger))) {
      return c.json({ code: "PASSWORD_COMPROMISED" }, 400);
    }
    const hash = await context.password.hash(password);
    const userId = await runAsSystem("create the first self-hosted account", () =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('rakazo:first-account'))::text AS "lock"`;
        const settings = await tx.deploymentSettings.findUniqueOrThrow({
          where: { id: "default" },
          select: { firstAccountCreatedAt: true },
        });
        if (settings.firstAccountCreatedAt || (await tx.user.findFirst({ select: { id: true } }))) {
          return null;
        }

        const id = randomUUID();
        const user = await tx.user.create({
          data: {
            id,
            name: "Account",
            email,
            emailVerified: true,
            accounts: {
              create: { id: randomUUID(), accountId: id, providerId: "credential", password: hash },
            },
          },
          select: { id: true },
        });
        await bootstrapUserSpace(tx, user);
        await tx.deploymentSettings.update({
          where: { id: "default" },
          data: { firstAccountCreatedAt: new Date() },
        });
        return user.id;
      }),
    );
    if (!userId) return c.body(null, 409);
    await recordSecurityEvent({
      type: "auth.sign_up",
      userId,
      metadata: { via: "/first-account" },
    });
    return c.body(null, 204);
  });
}
