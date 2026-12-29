import { createHmac, timingSafeEqual } from "node:crypto";
import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { emailLocale, welcomeEmail } from "@rakazo/auth";
import type { PrismaClient } from "@rakazo/db";
import { isOwnerRole, runAsSystem } from "@rakazo/db";
import { Hono } from "hono";
import type { ScheduleLifecycleEmail } from "./lifecycle-email.js";

const UNSUBSCRIBE_PATH = "/api/v1/email/unsubscribe";

function unsubscribeToken(secret: string, userId: string): string {
  return createHmac("sha256", secret).update(`marketing-unsubscribe:${userId}`).digest("base64url");
}

export function unsubscribeUrl(origin: string, secret: string, userId: string): string {
  const url = new URL(UNSUBSCRIBE_PATH, origin);
  url.searchParams.set("user", userId);
  url.searchParams.set("token", unsubscribeToken(secret, userId));
  return url.href;
}

function validToken(secret: string, userId: string, token: string): boolean {
  const expected = Buffer.from(unsubscribeToken(secret, userId));
  const actual = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Accounts older than this never get a welcome, including those created before the email existed.
const WELCOME_WINDOW_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The mails for an owner who has not started, and how long after sign-up each is due. */
export const SIGN_UP_EMAILS = [
  ["first-job", 2 * DAY_MS],
  ["getting-started", 4 * DAY_MS],
] as const;

export async function sendWelcomeEmail(
  deps: {
    prisma: PrismaClient;
    email: TransactionalEmailProvider;
    origin: string;
    secret: string;
    /** Queues the mail that follows the welcome; absent where no lifecycle mail is on. */
    schedule?: ScheduleLifecycleEmail;
    onError: (error: unknown) => void;
  },
  userId: string,
  /** The first sign-in comes before any app reports a language, so its browser's stands in. */
  headers?: Headers,
): Promise<void> {
  try {
    const user = await deps.prisma.user.findFirst({
      where: { id: userId, createdAt: { gte: new Date(Date.now() - WELCOME_WINDOW_MS) } },
      select: {
        email: true,
        name: true,
        locale: true,
        members: { select: { organizationId: true, role: true } },
      },
    });
    if (!user) return;
    const claim = await deps.prisma.emailSend.createMany({
      data: { userId, kind: "welcome" },
      skipDuplicates: true,
    });
    if (claim.count === 0) return;
    const message = await welcomeEmail(
      user,
      unsubscribeUrl(deps.origin, deps.secret, userId),
      emailLocale(user.locale, headers),
    );
    // The provider tracks the send, so shutdown drains it; sign-in does not wait on delivery.
    void deps.email.send(message).catch(deps.onError);
    // People invited into someone else's organization have their team to start with.
    const owned = user.members.find(({ role }) => isOwnerRole(role));
    if (!owned) return;
    const target = { organizationId: owned.organizationId, userId };
    for (const [kind, delayMs] of SIGN_UP_EMAILS)
      await deps.schedule?.(kind, target, new Date(Date.now() + delayMs), headers);
  } catch (error) {
    deps.onError(error);
  }
}

// GET only confirms: link scanners open every URL in an email. Mail clients POST (RFC 8058).
export function marketingEmailRoutes(prisma: PrismaClient, secret: string) {
  const app = new Hono();
  const verifiedUser = (url: string) => {
    const params = new URL(url).searchParams;
    const userId = params.get("user") ?? "";
    return userId && validToken(secret, userId, params.get("token") ?? "") ? userId : null;
  };
  app.get(UNSUBSCRIBE_PATH, (c) =>
    verifiedUser(c.req.url)
      ? page(
          `<form method="post"><button type="submit">Unsubscribe from Rakazo emails</button></form>`,
        )
      : page("This link is not valid.", 400),
  );
  app.post(UNSUBSCRIBE_PATH, async (c) => {
    const userId = verifiedUser(c.req.url);
    if (!userId) return page("This link is not valid.", 400);
    await runAsSystem("unsubscribe a user from product email", () =>
      prisma.user.updateMany({
        where: { id: userId, marketingEmailOptOutAt: null },
        data: { marketingEmailOptOutAt: new Date() },
      }),
    );
    return page("You're unsubscribed.");
  });
  return app;
}

function page(content: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Rakazo</title></head><body style="font-family: Arial, sans-serif; max-width: 480px; margin: 48px auto; padding: 0 24px">${content}</body></html>`,
    {
      status,
      headers: { "cache-control": "no-store", "content-type": "text/html; charset=utf-8" },
    },
  );
}
