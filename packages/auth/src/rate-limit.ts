import { createHash, randomUUID } from "node:crypto";
import { parseEnvFlag } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { CODE_SIGN_IN_PATH, SEND_SIGN_IN_CODE_PATH } from "./unproven-address.js";

export const CREDENTIAL_PATHS = [
  "/sign-in/email",
  "/sign-up/email",
  "/request-password-reset",
  SEND_SIGN_IN_CODE_PATH,
  CODE_SIGN_IN_PATH,
] as const;

interface EmailRateLimitRule {
  /** Window length in seconds. */
  window: number;
  /** Maximum requests per normalized email per window across all client IPs. */
  max: number;
}

export const EMAIL_RATE_LIMIT_RULES: Record<string, EmailRateLimitRule> = {
  "/sign-in/email": { window: 15 * 60, max: 10 },
  "/sign-up/email": { window: 15 * 60, max: 5 },
  "/request-password-reset": { window: 15 * 60, max: 5 },
  [SEND_SIGN_IN_CODE_PATH]: { window: 15 * 60, max: 5 },
  [CODE_SIGN_IN_PATH]: { window: 15 * 60, max: 10 },
};

/**
 * Shared across API processes. Off outside production so tests can sign in freely, unless
 * `AUTH_RATE_LIMIT_ENABLED` says otherwise.
 */
export function authRateLimitOptions(
  nodeEnv = process.env.NODE_ENV,
  override = process.env.AUTH_RATE_LIMIT_ENABLED,
) {
  const rule = { window: 15 * 60, max: 10 };
  return {
    enabled: parseEnvFlag("AUTH_RATE_LIMIT_ENABLED", override, nodeEnv === "production"),
    storage: "database" as const,
    customRules: {
      ...Object.fromEntries(CREDENTIAL_PATHS.map((path) => [path, rule])),
      "/request-account-deletion": { window: 600, max: 3 },
      "/request-identity-code": { window: 600, max: 3 },
      "/confirm-identity": rule,
      "/passkey/verify-authentication": rule,
      "/passkey/verify-registration": rule,
      // Sign-in pages request a challenge on load for passkey autofill.
      "/passkey/generate-authenticate-options": { window: 60, max: 30 },
      "/mobile-passkey/start": { window: 60, max: 30 },
      "/mobile-passkey/exchange": rule,
      "/phone-pairing/create": { window: 600, max: 10 },
      "/phone-pairing/exchange": rule,
    },
  };
}

export function emailRateLimitKey(path: string, email: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([path, email.trim().toLowerCase()]))
    .digest("hex");
  return `email-auth:${digest}`;
}

/**
 * Atomically increments the shared Postgres counter for `(path, email)` and returns
 * `0` when allowed or the remaining window in seconds when rate-limited.
 */
async function emailRateLimitRetryAfter(
  prisma: Pick<PrismaClient, "$queryRaw">,
  path: string,
  email: string,
  rule: EmailRateLimitRule,
  nowMs = Date.now(),
): Promise<number> {
  const key = emailRateLimitKey(path, email);
  const now = BigInt(nowMs);
  const windowMs = BigInt(rule.window * 1000);
  const cap = rule.max + 1;
  const [row] = await runAsSystem(
    "auth email rate limit",
    () =>
      prisma.$queryRaw<Array<{ count: number; lastRequest: bigint }>>`
        INSERT INTO "rateLimit" ("id", "key", "count", "lastRequest")
        VALUES (${randomUUID()}, ${key}, 1, ${now})
        ON CONFLICT ("key") DO UPDATE SET
          "count" = CASE
            WHEN (${now} - "rateLimit"."lastRequest") >= ${windowMs} THEN 1
            ELSE LEAST("rateLimit"."count" + 1, ${cap})
          END,
          "lastRequest" = CASE
            WHEN (${now} - "rateLimit"."lastRequest") >= ${windowMs} THEN ${now}
            ELSE "rateLimit"."lastRequest"
          END
        RETURNING "count", "lastRequest"
      `,
  );
  if (!row || row.count <= rule.max) return 0;
  const resetAt = Number(row.lastRequest) + rule.window * 1000;
  return Math.max(1, Math.min(rule.window, Math.ceil((resetAt - nowMs) / 1000)));
}

/**
 * Caps credential and email-sending auth routes per target email across all client IPs,
 * complementing Better Auth's per-IP rate limiter against distributed proxy pools.
 */
export function emailRateLimit(prisma: Pick<PrismaClient, "$queryRaw">): BetterAuthPlugin {
  return {
    id: "email-rate-limit",
    hooks: {
      before: [
        {
          matcher: (ctx) => Boolean(ctx.path && EMAIL_RATE_LIMIT_RULES[ctx.path]),
          handler: createAuthMiddleware(async (ctx) => {
            const rule = EMAIL_RATE_LIMIT_RULES[ctx.path];
            if (!rule) return;
            if (ctx.path === SEND_SIGN_IN_CODE_PATH && ctx.body?.type !== "sign-in") return;
            const raw: unknown = ctx.body?.email;
            if (typeof raw !== "string" || !raw.trim()) return;
            const retryAfter = await emailRateLimitRetryAfter(prisma, ctx.path, raw, rule);
            if (retryAfter > 0) {
              throw new APIError(
                "TOO_MANY_REQUESTS",
                {
                  code: "TOO_MANY_REQUESTS",
                  message: "Too many requests. Please try again later.",
                },
                {
                  "Retry-After": String(retryAfter),
                  "X-Retry-After": String(retryAfter),
                },
              );
            }
          }),
        },
      ],
    },
  };
}
