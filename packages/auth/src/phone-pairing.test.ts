import http from "node:http";
import { buildPhonePairingUrl, parsePhonePairingUrl } from "@rakazo/contracts";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseSetCookieHeader } from "better-auth/cookies";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signedBearer } from "./account-security.js";
import {
  PAIRED_PHONE_USER_AGENT_PREFIX,
  PHONE_PAIRING_CODE_PREFIX,
  PHONE_PAIRING_CODE_TTL_MS,
  phonePairing,
} from "./phone-pairing.js";

const origin = "http://127.0.0.1:45173";

type MemoryDb = Record<string, Array<Record<string, unknown>>> & {
  user: Array<Record<string, unknown>>;
  session: Array<Record<string, unknown>>;
  account: Array<Record<string, unknown>>;
  verification: Array<Record<string, unknown>>;
};

function createHarness(options: { enabled?: boolean } = {}) {
  const db: MemoryDb = { user: [], session: [], account: [], verification: [] };
  const deletedSessions: string[] = [];

  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        db.user.find((u) => u.id === where.id) ?? null,
    },
    session: {
      findFirst: async ({
        where,
      }: {
        where: {
          id?: string;
          userId: string;
          expiresAt?: { gt: Date };
          userAgent?: { startsWith: string };
        };
      }) =>
        db.session.find((s) => {
          if (s.userId !== where.userId) return false;
          if (where.id && s.id !== where.id) return false;
          if (where.expiresAt && new Date(s.expiresAt as Date) <= where.expiresAt.gt) return false;
          if (
            where.userAgent?.startsWith &&
            !(typeof s.userAgent === "string" && s.userAgent.startsWith(where.userAgent.startsWith))
          ) {
            return false;
          }
          return true;
        }) ?? null,
      findMany: async ({
        where,
      }: {
        where: {
          userId: string;
          expiresAt?: { gt: Date };
          userAgent?: { startsWith: string };
        };
      }) =>
        db.session.filter((s) => {
          if (s.userId !== where.userId) return false;
          if (where.expiresAt && new Date(s.expiresAt as Date) <= where.expiresAt.gt) return false;
          if (
            where.userAgent?.startsWith &&
            !(typeof s.userAgent === "string" && s.userAgent.startsWith(where.userAgent.startsWith))
          ) {
            return false;
          }
          return true;
        }),
    },
    verification: {
      deleteMany: async ({ where }: { where: { value?: { contains: string } } }) => {
        const before = db.verification.length;
        db.verification = db.verification.filter((v) => {
          if (
            where.value?.contains &&
            typeof v.value === "string" &&
            v.value.includes(where.value.contains)
          ) {
            return false;
          }
          return true;
        });
        return { count: before - db.verification.length };
      },
    },
  };

  const auth = betterAuth({
    baseURL: origin,
    secret: "offline-auth-secret-at-least-32-characters",
    trustedOrigins: [origin, "rakazo://"],
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    databaseHooks: {
      session: {
        delete: {
          after: async (session) => {
            deletedSessions.push(session.id);
          },
        },
      },
    },
    verification: {
      storeIdentifier: {
        default: "plain",
        overrides: {
          [PHONE_PAIRING_CODE_PREFIX]: "hashed",
        },
      },
    },
    plugins: [signedBearer, phonePairing(prisma as never, options)],
  });

  const desktopJar = new Map<string, string>();
  async function desktopCall(path: string, body?: unknown) {
    const response = await auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          origin,
          "content-type": "application/json",
          cookie: [...desktopJar].map(([k, v]) => `${k}=${v}`).join("; "),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    for (const [name, cookie] of parseSetCookieHeader(response.headers.get("set-cookie") ?? "")) {
      if (cookie["max-age"] === 0) desktopJar.delete(name);
      else desktopJar.set(name, cookie.value);
    }
    return {
      status: response.status,
      headers: response.headers,
      // biome-ignore lint/suspicious/noExplicitAny: test helper parses arbitrary JSON payloads
      body: (await response.json().catch(() => null)) as any,
    };
  }

  async function mobileCall(
    path: string,
    options: { body?: unknown; token?: string; requestOrigin?: string } = {},
  ) {
    const response = await auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: options.body === undefined ? "GET" : "POST",
        headers: {
          origin: options.requestOrigin ?? "rakazo://",
          "content-type": "application/json",
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      }),
    );
    return {
      status: response.status,
      headers: response.headers,
      token: response.headers.get("set-auth-token"),
      // biome-ignore lint/suspicious/noExplicitAny: test helper parses arbitrary JSON payloads
      body: (await response.json().catch(() => null)) as any,
    };
  }

  return { db, deletedSessions, desktopCall, mobileCall };
}

describe("phone pairing auth plugin", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pairs a phone with a hashed one-time code, prevents replay, and enforces session scope", async () => {
    const { db, desktopCall, mobileCall } = createHarness();
    const signup = await desktopCall("/sign-up/email", {
      email: "owner@example.test",
      password: "a-long-test-password",
      name: "Owner",
    });
    expect(signup.status).toBe(200);

    // Unauthenticated callers cannot create pairing codes.
    expect((await mobileCall("/phone-pairing/create", { body: {} })).status).toBe(401);

    const created = await desktopCall("/phone-pairing/create", {});
    expect(created.status).toBe(200);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const { code, expiresAt } = created.body as { code: string; expiresAt: string };
    expect(code.length).toBeGreaterThanOrEqual(40);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());

    // The verification table stores only a hash, never the raw pairing code.
    expect(db.verification).toHaveLength(1);
    expect(String(db.verification[0]!.identifier)).not.toContain(code);

    // Untrusted browser origin is refused on exchange without consuming the code.
    const badOrigin = await mobileCall("/phone-pairing/exchange", {
      body: { code, deviceName: "Evil" },
      requestOrigin: "https://evil.example",
    });
    expect(badOrigin.status).toBe(403);

    // Mobile exchanges the code and receives a signed bearer token.
    const exchanged = await mobileCall("/phone-pairing/exchange", {
      body: { code, deviceName: "iPhone 16\nPro" },
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("cache-control")).toBe("no-store");
    expect(exchanged.token).toBeTruthy();
    expect(exchanged.body).toEqual({
      user: { id: expect.any(String), email: "owner@example.test", name: "Owner" },
    });

    // Replay with the same code is rejected.
    const replay = await mobileCall("/phone-pairing/exchange", {
      body: { code, deviceName: "Replay" },
    });
    expect(replay.status).toBe(400);
    expect(replay.body).toMatchObject({ code: "INVALID_PAIRING_CODE" });

    // The paired phone's bearer token authenticates as the owner.
    const session = await mobileCall("/get-session", { token: exchanged.token! });
    expect(session.status).toBe(200);
    expect(session.body?.user?.email).toBe("owner@example.test");
    expect(session.body?.session?.userAgent).toBe(`${PAIRED_PHONE_USER_AGENT_PREFIX}iPhone 16 Pro`);

    // A paired phone session cannot mint new pairing codes.
    const nested = await mobileCall("/phone-pairing/create", {
      body: {},
      token: exchanged.token!,
    });
    expect(nested.status).toBe(403);
    expect(nested.body).toMatchObject({ code: "PAIRED_PHONE_CANNOT_PAIR" });

    // Desktop lists the paired phone without exposing any session token.
    const listed = await desktopCall("/phone-pairing/list");
    expect(listed.status).toBe(200);
    expect(listed.body.sessions).toHaveLength(1);
    expect(listed.body.sessions[0]).toMatchObject({
      deviceName: "iPhone 16 Pro",
    });
    expect(listed.body.sessions[0].token).toBeUndefined();
  });

  it("rejects expired pairing codes, signed-out issuing sessions, and deactivated accounts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 6, 1, 12, 0, 0));

    const { db, desktopCall, mobileCall } = createHarness();
    await desktopCall("/sign-up/email", {
      email: "owner@example.test",
      password: "a-long-test-password",
      name: "Owner",
    });

    const first = await desktopCall("/phone-pairing/create", {});
    vi.setSystemTime(Date.UTC(2026, 6, 1, 12, 0, 0) + PHONE_PAIRING_CODE_TTL_MS + 1_000);
    const expired = await mobileCall("/phone-pairing/exchange", {
      body: { code: first.body.code, deviceName: "Android" },
    });
    expect(expired.status).toBe(400);
    expect(expired.body).toMatchObject({ code: "INVALID_PAIRING_CODE" });

    // Signing out the issuing desktop session invalidates outstanding pairing codes.
    const beforeLogout = await desktopCall("/phone-pairing/create", {});
    await desktopCall("/sign-out", {});
    const afterLogout = await mobileCall("/phone-pairing/exchange", {
      body: { code: beforeLogout.body.code, deviceName: "Android" },
    });
    expect(afterLogout.status).toBe(400);
    expect(afterLogout.body).toMatchObject({ code: "INVALID_PAIRING_CODE" });

    // Sign back in and verify deactivated account cannot exchange even a fresh pairing code.
    await desktopCall("/sign-in/email", {
      email: "owner@example.test",
      password: "a-long-test-password",
    });
    const second = await desktopCall("/phone-pairing/create", {});
    db.user[0]!.deactivatedAt = new Date();
    const deactivated = await mobileCall("/phone-pairing/exchange", {
      body: { code: second.body.code, deviceName: "Android" },
    });
    expect(deactivated.status).toBe(400);
    expect(deactivated.body).toMatchObject({ code: "INVALID_PAIRING_CODE" });
  });

  it("revokes individual or all paired phones and pending codes without ending desktop session", async () => {
    const { deletedSessions, desktopCall, mobileCall } = createHarness();
    await desktopCall("/sign-up/email", {
      email: "owner@example.test",
      password: "a-long-test-password",
      name: "Owner",
    });

    const c1 = await desktopCall("/phone-pairing/create", {});
    const p1 = await mobileCall("/phone-pairing/exchange", {
      body: { code: c1.body.code, deviceName: "iPhone" },
    });
    const c2 = await desktopCall("/phone-pairing/create", {});
    const p2 = await mobileCall("/phone-pairing/exchange", {
      body: { code: c2.body.code, deviceName: "Pixel" },
    });
    const pendingCode = await desktopCall("/phone-pairing/create", {});

    const listed = await desktopCall("/phone-pairing/list");
    expect(listed.body.sessions).toHaveLength(2);
    const iphoneSessionId = listed.body.sessions.find(
      (s: { deviceName: string }) => s.deviceName === "iPhone",
    ).sessionId;

    // Revoke just iPhone.
    const revokeOne = await desktopCall("/phone-pairing/revoke", { sessionId: iphoneSessionId });
    expect(revokeOne.status).toBe(200);
    expect(revokeOne.body).toEqual({ revoked: 1 });
    expect((await mobileCall("/get-session", { token: p1.token! })).body).toBeNull();
    expect((await mobileCall("/get-session", { token: p2.token! })).body?.user?.email).toBe(
      "owner@example.test",
    );

    // Revoke all remaining phones and pending pairing codes.
    const revokeAll = await desktopCall("/phone-pairing/revoke", { all: true });
    expect(revokeAll.status).toBe(200);
    expect(revokeAll.body).toEqual({ revoked: 1 });
    expect((await mobileCall("/get-session", { token: p2.token! })).body).toBeNull();
    expect(
      (await mobileCall("/phone-pairing/exchange", { body: { code: pendingCode.body.code } }))
        .status,
    ).toBe(400);

    // Desktop session stays signed in, and Better Auth delete hooks fired for both phones.
    expect((await desktopCall("/get-session")).body?.user?.email).toBe("owner@example.test");
    expect(deletedSessions).toHaveLength(2);
  });

  it("completes a reachable end-to-end TCP HTTP pairing and revocation flow", async () => {
    const db: MemoryDb = { user: [], session: [], account: [], verification: [] };
    const prisma = {
      user: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          db.user.find((u) => u.id === where.id) ?? null,
      },
      session: {
        findFirst: async ({
          where,
        }: {
          where: { id?: string; userId: string; userAgent?: { startsWith: string } };
        }) =>
          db.session.find(
            (s) =>
              s.userId === where.userId &&
              (!where.id || s.id === where.id) &&
              (!where.userAgent?.startsWith ||
                (typeof s.userAgent === "string" &&
                  s.userAgent.startsWith(where.userAgent.startsWith))),
          ) ?? null,
        findMany: async ({
          where,
        }: {
          where: { userId: string; userAgent?: { startsWith: string } };
        }) =>
          db.session.filter(
            (s) =>
              s.userId === where.userId &&
              (!where.userAgent?.startsWith ||
                (typeof s.userAgent === "string" &&
                  s.userAgent.startsWith(where.userAgent.startsWith))),
          ),
      },
      verification: { deleteMany: async () => ({ count: 0 }) },
    };

    let serverOrigin = "";
    let authInstance: { handler: (request: Request) => Promise<Response> };
    const server = http.createServer(async (req, res) => {
      if (req.url === "/rpc/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ json: { ok: true, version: "e2e" } }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const response = await authInstance.handler(
        new Request(`${serverOrigin}${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === "GET" ? undefined : Buffer.concat(chunks),
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      serverOrigin = `http://127.0.0.1:${address.port}`;
      authInstance = betterAuth({
        baseURL: serverOrigin,
        secret: "e2e-pairing-secret-at-least-32-characters",
        trustedOrigins: [serverOrigin, "rakazo://"],
        database: memoryAdapter(db),
        emailAndPassword: { enabled: true },
        verification: {
          storeIdentifier: {
            default: "plain",
            overrides: { [PHONE_PAIRING_CODE_PREFIX]: "hashed" },
          },
        },
        plugins: [signedBearer, phonePairing(prisma as never)],
      });

      const signup = await fetch(`${serverOrigin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: serverOrigin },
        body: JSON.stringify({
          email: "host@example.test",
          password: "a-long-test-password",
          name: "Host",
        }),
      });
      expect(signup.status).toBe(200);
      const cookie = [...parseSetCookieHeader(signup.headers.get("set-cookie") ?? "")]
        .map(([k, v]) => `${k}=${v.value}`)
        .join("; ");

      const created = (await (
        await fetch(`${serverOrigin}/api/auth/phone-pairing/create`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: serverOrigin, cookie },
          body: "{}",
        })
      ).json()) as { code: string };

      const link = buildPhonePairingUrl(serverOrigin, created.code);
      expect(link).toBeTruthy();
      const parsed = parsePhonePairingUrl(link!);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const health = (await (
        await fetch(`${parsed.server}/rpc/health`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "rakazo://" },
          body: JSON.stringify({ json: {} }),
        })
      ).json()) as { json?: { ok?: boolean } };
      expect(health.json?.ok).toBe(true);

      const exchanged = await fetch(`${parsed.server}/api/auth/phone-pairing/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "rakazo://" },
        body: JSON.stringify({ code: parsed.code, deviceName: "iPhone 16" }),
      });
      const token = exchanged.headers.get("set-auth-token");
      expect(exchanged.status).toBe(200);
      expect(token).toBeTruthy();

      const session = (await (
        await fetch(`${parsed.server}/api/auth/get-session`, {
          headers: { origin: "rakazo://", authorization: `Bearer ${token}` },
        })
      ).json()) as { user?: { email?: string } } | null;
      expect(session?.user?.email).toBe("host@example.test");

      const revoke = await fetch(`${serverOrigin}/api/auth/phone-pairing/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: serverOrigin, cookie },
        body: JSON.stringify({ all: true }),
      });
      expect(revoke.status).toBe(200);

      const afterRevoke = await (
        await fetch(`${parsed.server}/api/auth/get-session`, {
          headers: { origin: "rakazo://", authorization: `Bearer ${token}` },
        })
      ).json();
      expect(afterRevoke).toBeNull();
    } finally {
      server.close();
    }
  });

  it("refuses create and exchange when phone pairing is disabled", async () => {
    const { desktopCall, mobileCall } = createHarness({ enabled: false });
    await desktopCall("/sign-up/email", {
      email: "owner@example.test",
      password: "a-long-test-password",
      name: "Owner",
    });

    const created = await desktopCall("/phone-pairing/create", {});
    expect(created.status).toBe(403);
    expect(created.body).toMatchObject({ code: "PHONE_PAIRING_DISABLED" });

    const exchanged = await mobileCall("/phone-pairing/exchange", {
      body: { code: "a".repeat(43), deviceName: "iPhone" },
    });
    expect(exchanged.status).toBe(403);
    expect(exchanged.body).toMatchObject({ code: "PHONE_PAIRING_DISABLED" });

    // Listing and revoking remain available so users can inspect or revoke existing sessions.
    expect((await desktopCall("/phone-pairing/list")).status).toBe(200);
    expect((await desktopCall("/phone-pairing/revoke", { all: true })).status).toBe(200);
  });
});
