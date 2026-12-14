import { describe, expect, it, vi } from "vitest";
import { API_KEY_RATE_LIMIT, createAuth } from "./index.js";

function authWithApiKeys(apiKeyRequestsPerMinute?: number) {
  const createdRows: Array<Record<string, unknown>> = [];
  const updateMany = vi.fn(async () => ({ count: 2 }));
  const prisma = {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        email: "user@autobots.test",
      })),
    },
    apiKey: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdRows.push(data);
        return data;
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      updateMany,
    },
  };
  const auth = createAuth(prisma as never, {
    secret: "test-auth-secret-of-at-least-32-characters",
    baseURL: "https://api.example.test",
    webOrigin: "https://app.example.test",
    signupsEnabled: "true",
    signupAllowlist: "",
    ...(apiKeyRequestsPerMinute !== undefined ? { apiKeyRequestsPerMinute } : {}),
  });
  return { auth, createdRows, updateMany };
}

describe("API key rate limit configuration", () => {
  it("writes the default 60/min rate limit and honors a configured override on new keys", async () => {
    const defaultAuth = authWithApiKeys();
    await defaultAuth.auth.createApiKey("user-1", "default-key");
    expect(defaultAuth.createdRows[0]).toMatchObject({
      rateLimitEnabled: true,
      rateLimitTimeWindow: API_KEY_RATE_LIMIT.timeWindow,
      rateLimitMax: 60,
    });

    const customAuth = authWithApiKeys(240);
    await customAuth.auth.createApiKey("user-1", "batch-key");
    expect(customAuth.createdRows[0]).toMatchObject({
      rateLimitEnabled: true,
      rateLimitTimeWindow: API_KEY_RATE_LIMIT.timeWindow,
      rateLimitMax: 240,
    });
  });

  it("syncs existing rate-limited API keys to the configured per-minute limit", async () => {
    const { auth, updateMany } = authWithApiKeys(180);
    await expect(auth.syncApiKeyRateLimit()).resolves.toBe(2);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        AND: [
          { OR: [{ rateLimitEnabled: true }, { rateLimitEnabled: null }] },
          { OR: [{ rateLimitMax: { not: 180 } }, { rateLimitMax: null }] },
        ],
      },
      data: { rateLimitMax: 180 },
    });
  });
});
