import { generateKeyPairSync, sign } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { Auth } from "./index.js";
import { mcpOAuthAccess } from "./mcp-oauth.js";
import { MCP_SCOPE } from "./mcp-oauth-config.js";

const config = {
  resource: "https://rakazo.test/mcp",
  issuer: "https://rakazo.test",
  consentPage: "https://rakazo.test/oauth/consent",
};

function createTokenSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: "mcp-test-key",
    alg: "EdDSA",
    use: "sig",
  };
  const auth = {
    api: { getJwks: vi.fn(async () => ({ keys: [jwk] })) },
    $context: Promise.resolve({ internalAdapter: {} }),
  } as unknown as Auth;

  const signToken = (claims: Record<string, unknown>) => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "EdDSA", typ: "at+jwt", kid: "mcp-test-key" });
    const payload = encode({
      iss: config.issuer,
      aud: config.resource,
      exp: Math.floor(Date.now() / 1000) + 300,
      sub: "user-1",
      azp: "client-1",
      rakazo_mcp_consent: "consent-1",
      ...claims,
    });
    const signature = sign(null, Buffer.from(`${header}.${payload}`), privateKey).toString(
      "base64url",
    );
    return `${header}.${payload}.${signature}`;
  };

  const requestWith = (claims: Record<string, unknown>) =>
    new Request(config.resource, {
      method: "POST",
      headers: { authorization: `Bearer ${signToken(claims)}` },
    });

  return { auth, requestWith };
}

describe("mcpOAuthAccess authenticate", () => {
  it("authorizes an offline_access token without sid against the active user, consent, and client", async () => {
    const { auth, requestWith } = createTokenSigner();
    const userFindFirst = vi
      .fn()
      .mockResolvedValueOnce({ email: "user@rakazo.test" })
      .mockResolvedValueOnce({ email: "user@rakazo.test" })
      .mockResolvedValueOnce(null);
    const sessionFindFirst = vi.fn();
    const prisma = {
      user: { findFirst: userFindFirst },
      session: { findFirst: sessionFindFirst },
    } as unknown as PrismaClient;

    const access = mcpOAuthAccess(auth, prisma, config);
    const grant = await access.authenticate(requestWith({ scope: `${MCP_SCOPE} offline_access` }));

    expect(grant).toMatchObject({
      userId: "user-1",
      email: "user@rakazo.test",
      clientId: "client-1",
    });
    expect(sessionFindFirst).not.toHaveBeenCalled();
    expect(userFindFirst).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        deactivatedAt: null,
        oauthConsents: {
          some: {
            id: "consent-1",
            clientId: "client-1",
            resources: { has: config.resource },
            scopes: { has: MCP_SCOPE },
            client: { OR: [{ disabled: false }, { disabled: null }] },
          },
        },
      },
      select: { email: true },
    });
    await expect(grant.stillActive()).resolves.toBe(true);
    await expect(grant.stillActive()).resolves.toBe(false);
  });

  it("rejects an offline_access token when the user is deactivated, consent is deleted, or client is disabled", async () => {
    const { auth, requestWith } = createTokenSigner();
    const userFindFirst = vi.fn().mockResolvedValue(null);
    const sessionFindFirst = vi.fn();
    const prisma = {
      user: { findFirst: userFindFirst },
      session: { findFirst: sessionFindFirst },
    } as unknown as PrismaClient;

    const access = mcpOAuthAccess(auth, prisma, config);
    await expect(
      access.authenticate(requestWith({ scope: `${MCP_SCOPE} offline_access` })),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(userFindFirst).toHaveBeenCalledTimes(1);
    expect(sessionFindFirst).not.toHaveBeenCalled();
  });

  it("rejects a non-offline_access token without sid", async () => {
    const { auth, requestWith } = createTokenSigner();
    const userFindFirst = vi.fn();
    const sessionFindFirst = vi.fn();
    const prisma = {
      user: { findFirst: userFindFirst },
      session: { findFirst: sessionFindFirst },
    } as unknown as PrismaClient;

    const access = mcpOAuthAccess(auth, prisma, config);
    await expect(access.authenticate(requestWith({ scope: MCP_SCOPE }))).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(userFindFirst).not.toHaveBeenCalled();
    expect(sessionFindFirst).not.toHaveBeenCalled();
  });

  it("requires an unexpired session for a non-offline_access token", async () => {
    const { auth, requestWith } = createTokenSigner();
    const userFindFirst = vi.fn();
    const sessionFindFirst = vi
      .fn()
      .mockResolvedValueOnce({ user: { email: "user@rakazo.test" } })
      .mockResolvedValueOnce(null);
    const prisma = {
      user: { findFirst: userFindFirst },
      session: { findFirst: sessionFindFirst },
    } as unknown as PrismaClient;

    const access = mcpOAuthAccess(auth, prisma, config);
    const grant = await access.authenticate(requestWith({ scope: MCP_SCOPE, sid: "session-1" }));
    expect(grant).toMatchObject({
      userId: "user-1",
      email: "user@rakazo.test",
      clientId: "client-1",
    });
    expect(userFindFirst).not.toHaveBeenCalled();
    expect(sessionFindFirst).toHaveBeenCalledWith({
      where: {
        id: "session-1",
        userId: "user-1",
        expiresAt: { gt: expect.any(Date) },
        user: {
          deactivatedAt: null,
          oauthConsents: {
            some: {
              id: "consent-1",
              clientId: "client-1",
              resources: { has: config.resource },
              scopes: { has: MCP_SCOPE },
              client: { OR: [{ disabled: false }, { disabled: null }] },
            },
          },
        },
      },
      select: { user: { select: { email: true } } },
    });

    await expect(
      access.authenticate(requestWith({ scope: MCP_SCOPE, sid: "session-1" })),
    ).rejects.toMatchObject({ statusCode: 401 });
  });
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
