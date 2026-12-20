import type { PrismaClient } from "@rakazo/db";
import { verifyAccessTokenRequest } from "better-auth/oauth2";
import { describe, expect, it, vi } from "vitest";
import type { Auth } from "./index.js";
import { mcpOAuthAccess } from "./mcp-oauth.js";

vi.mock("better-auth/oauth2", { spy: true });

it("verifies avatar proofs against the public request path but keeps the MCP audience", async () => {
  const resource = "https://rakazo.test/api/mcp";
  const access = mcpOAuthAccess(
    { $context: Promise.resolve({ internalAdapter: {} }) } as unknown as Auth,
    {} as PrismaClient,
    { resource, issuer: "https://rakazo.test", consentPage: "https://rakazo.test/oauth/consent" },
  );
  const request = new Request("http://internal.test/api/mcp/avatars/space/bot?v=1");
  await expect(access.authenticate(request)).rejects.toThrow();
  expect(verifyAccessTokenRequest).toHaveBeenCalledWith(
    expect.objectContaining({ method: "GET", url: `${resource}/avatars/space/bot` }),
    expect.objectContaining({ verifyOptions: expect.objectContaining({ audience: resource }) }),
  );
});

describe("mcpOAuthAccess requestRetryAfter", () => {
  it("uses a distinct primary key per attempt so concurrent first-window inserts only conflict on key", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const prisma = {
      $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql: strings.join("?"), values });
        return calls.length <= 2 ? 1 : 0;
      }),
    } as unknown as PrismaClient;

    const access = mcpOAuthAccess({} as Auth, prisma, {
      resource: "https://rakazo.test/mcp",
      issuer: "https://rakazo.test",
      consentPage: "https://rakazo.test/oauth/consent",
    });
    const grant = {
      userId: "user-1",
      email: "user@rakazo.test",
      clientId: "client-1",
      stillActive: async () => true,
    };

    const [first, second] = await Promise.all([
      access.requestRetryAfter(grant),
      access.requestRetryAfter(grant),
    ]);
    const limited = await access.requestRetryAfter(grant);

    expect(first).toBe(0);
    expect(second).toBe(0);
    expect(limited).toBeGreaterThan(0);
    expect(calls).toHaveLength(3);
    const [firstId, firstKey] = calls[0]!.values;
    const [secondId, secondKey] = calls[1]!.values;
    expect(typeof firstId).toBe("string");
    expect(typeof secondId).toBe("string");
    expect(firstId).not.toBe(secondId);
    expect(firstId).not.toBe(firstKey);
    expect(secondId).not.toBe(secondKey);
    expect(firstKey).toBe(secondKey);
    expect(calls[0]!.values.at(-1)).toBe(60);
  });

  it("enforces a configured per-minute request cap", async () => {
    const calls: Array<{ values: unknown[] }> = [];
    const prisma = {
      $executeRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ values });
        return 1;
      }),
    } as unknown as PrismaClient;
    const access = mcpOAuthAccess(
      {} as Auth,
      prisma,
      {
        resource: "https://rakazo.test/mcp",
        issuer: "https://rakazo.test",
        consentPage: "https://rakazo.test/oauth/consent",
      },
      240,
    );
    await expect(
      access.requestRetryAfter({
        userId: "user-1",
        email: "user@rakazo.test",
        clientId: "client-1",
        stillActive: async () => true,
      }),
    ).resolves.toBe(0);
    expect(calls[0]?.values.at(-1)).toBe(240);
  });
});
