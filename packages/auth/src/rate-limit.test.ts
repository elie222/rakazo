import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_IP_HEADER, createAuth } from "./index.js";
import { EMAIL_RATE_LIMIT_RULES, emailRateLimitKey } from "./rate-limit.js";

/** In-memory mirror of the Postgres `"rateLimit"` upsert in `emailRateLimitRetryAfter`. */
function createRateLimitPrisma() {
  const rows = new Map<string, { count: number; lastRequest: bigint }>();
  const rawCalls: string[] = [];
  const prisma = {
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      // Values order in emailRateLimitRetryAfter: id, key, now, now, windowMs, cap, now, windowMs, now
      const key = String(values[1]);
      const now = BigInt(values[2] as bigint);
      const windowMs = BigInt(values[4] as bigint);
      const cap = Number(values[5]);
      rawCalls.push(key);
      const existing = rows.get(key);
      if (!existing || now - existing.lastRequest >= windowMs) {
        const next = { count: 1, lastRequest: now };
        rows.set(key, next);
        return [next];
      }
      const next = {
        count: Math.min(existing.count + 1, cap),
        lastRequest: existing.lastRequest,
      };
      rows.set(key, next);
      return [next];
    }),
    user: {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    verification: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue(null),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    rateLimit: {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue(null),
    },
  };
  return { prisma, rows, rawCalls };
}

function makeAuth(prisma: ReturnType<typeof createRateLimitPrisma>["prisma"]) {
  return createAuth(prisma as never, {
    secret: "offline-auth-secret-at-least-32-characters",
    baseURL: "https://api.example.test",
    webOrigin: "https://app.example.test",
    signupsEnabled: "true",
    signupAllowlist: "",
    email: {
      describe: () => ({
        id: "offline-email",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { transactional: true },
      }),
      send: vi.fn().mockResolvedValue(undefined),
    },
  });
}

describe("per-email auth rate limiting", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("blocks distributed sign-in attempts against one email across rotating IPs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-25T14:00:00.000Z"));
    vi.stubEnv("AUTH_RATE_LIMIT_ENABLED", "true");

    const { prisma } = createRateLimitPrisma();
    const auth = makeAuth(prisma);
    const max = EMAIL_RATE_LIMIT_RULES["/sign-in/email"]!.max;

    const signIn = (ip: string, email: string) =>
      auth.handler(
        new Request("https://api.example.test/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.example.test",
            [CLIENT_IP_HEADER]: ip,
          },
          body: JSON.stringify({ email, password: "wrong-password-123" }),
        }),
      );

    for (let i = 0; i < max; i++) {
      // Vary case and client IP on every request to prove normalization and IP independence.
      const target = i % 2 === 0 ? "Target@Example.test" : "target@example.test";
      const res = await signIn(`198.51.100.${i + 1}`, target);
      expect(res.status, `attempt ${i + 1}`).toBe(401);
    }

    const blocked = await signIn("203.0.113.99", "target@example.test");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(blocked.headers.get("x-retry-after")).toBe(blocked.headers.get("retry-after"));

    // Another email address is unaffected.
    const other = await signIn("203.0.113.100", "other@example.test");
    expect(other.status).toBe(401);

    // Once the 15-minute window passes, the target email can try again.
    vi.setSystemTime(Date.now() + EMAIL_RATE_LIMIT_RULES["/sign-in/email"]!.window * 1000);
    const afterWindow = await signIn("203.0.113.101", "target@example.test");
    expect(afterWindow.status).toBe(401);
  });

  it("caps email-sending routes per target address across rotating IPs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-25T14:00:00.000Z"));
    vi.stubEnv("AUTH_RATE_LIMIT_ENABLED", "true");

    const { prisma } = createRateLimitPrisma();
    const auth = makeAuth(prisma);
    const max = EMAIL_RATE_LIMIT_RULES["/request-password-reset"]!.max;

    const requestReset = (ip: string) =>
      auth.handler(
        new Request("https://api.example.test/api/auth/request-password-reset", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.example.test",
            [CLIENT_IP_HEADER]: ip,
          },
          body: JSON.stringify({ email: "victim@example.test" }),
        }),
      );

    for (let i = 0; i < max; i++) {
      const res = await requestReset(`198.51.100.${i + 1}`);
      expect(res.status, `reset attempt ${i + 1}`).toBe(200);
    }

    const blocked = await requestReset("203.0.113.50");
    expect(blocked.status).toBe(429);
  });

  it("stores a hashed key instead of the raw email address and ignores unused OTP types", async () => {
    vi.stubEnv("AUTH_RATE_LIMIT_ENABLED", "true");
    const { prisma, rawCalls } = createRateLimitPrisma();
    const auth = makeAuth(prisma);

    const key = emailRateLimitKey("/sign-in/email", "Alice@Example.test");
    expect(key).toMatch(/^email-auth:[a-f0-9]{64}$/);
    expect(key).not.toContain("alice");
    expect(key).not.toContain("/sign-in/");

    const unused = await auth.handler(
      new Request("https://api.example.test/api/auth/email-otp/send-verification-otp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.example.test",
          [CLIENT_IP_HEADER]: "198.51.100.1",
        },
        body: JSON.stringify({ email: "alice@example.test", type: "email-verification" }),
      }),
    );
    expect(unused.status).toBe(404);
    expect(rawCalls).toHaveLength(0);
  });
});
