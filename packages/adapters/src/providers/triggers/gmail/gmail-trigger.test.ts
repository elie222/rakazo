import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GmailTriggerProvider, gmailTriggerConfigFromEnv } from "./gmail-trigger.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: "jwk" }), kid: "kid-1", alg: "RS256", use: "sig" };

function signPushJwt(claims: Record<string, unknown>, kid = "kid-1"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString(
    "base64url",
  );
  return `${header}.${payload}.${signature}`;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("gmailTriggerConfigFromEnv", () => {
  it("stays off until client id, secret, topic, service account, and audience/origin are configured", () => {
    expect(gmailTriggerConfigFromEnv({})).toBeUndefined();
    expect(
      gmailTriggerConfigFromEnv({
        GMAIL_OAUTH_CLIENT_ID: "cid",
        GMAIL_OAUTH_CLIENT_SECRET: "csec",
        GMAIL_PUBSUB_TOPIC: "projects/p/topics/gmail",
        API_URL: "https://api.example.test/",
      }),
    ).toBeUndefined();
    expect(
      gmailTriggerConfigFromEnv({
        GMAIL_OAUTH_CLIENT_ID: "cid",
        GMAIL_OAUTH_CLIENT_SECRET: "csec",
        GMAIL_PUBSUB_TOPIC: "projects/p/topics/gmail",
        GMAIL_PUBSUB_SERVICE_ACCOUNT: "pubsub@demo.iam.gserviceaccount.com",
        API_URL: "https://api.example.test/",
      }),
    ).toEqual({
      clientId: "cid",
      clientSecret: "csec",
      pubsubTopic: "projects/p/topics/gmail",
      pushAudience: "https://api.example.test/api/v1/triggers/webhook/gmail",
      pushServiceAccount: "pubsub@demo.iam.gserviceaccount.com",
    });
  });
});

describe("GmailTriggerProvider", () => {
  const config = {
    clientId: "client-id",
    clientSecret: "client-secret",
    pubsubTopic: "projects/demo/topics/gmail-push",
    pushAudience: "https://api.example.test/api/v1/triggers/webhook/gmail",
    pushServiceAccount: "pubsub@demo.iam.gserviceaccount.com",
  };
  const now = 1_800_000_000_000;

  it("subscribes via users.watch and unsubscribes via users.stop", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href === "https://oauth2.googleapis.com/token") {
        return jsonResponse({ access_token: "at-1", expires_in: 3600 });
      }
      if (href.endsWith("/watch")) {
        return jsonResponse({ historyId: "500", expiration: String(now + 7 * 86_400_000) });
      }
      if (href.endsWith("/stop")) {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    const provider = new GmailTriggerProvider(config, {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    });
    const sub = await provider.subscribe({
      accountId: "acc-1",
      externalAccountId: "Alice@Example.test",
      app: "gmail",
      event: "message.received",
      credentials: { refreshToken: "rt-1" },
      webhookUrl: config.pushAudience,
    });
    expect(sub).toEqual({
      externalId: "alice@example.test",
      cursor: "500",
      expiresAt: new Date(now + 7 * 86_400_000),
    });

    await provider.unsubscribe({
      externalId: "alice@example.test",
      externalAccountId: "alice@example.test",
      app: "gmail",
      event: "message.received",
      credentials: { refreshToken: "rt-1" },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://gmail.googleapis.com/gmail/v1/users/me/stop",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("verifies Google OIDC JWT, fetches history delta, and emits normalized events", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href === "https://www.googleapis.com/oauth2/v3/certs") {
        return jsonResponse({ keys: [JWK] });
      }
      if (href === "https://oauth2.googleapis.com/token") {
        return jsonResponse({ access_token: "at-1", expires_in: 3600 });
      }
      if (href.includes("/history?")) {
        return jsonResponse({
          historyId: "105",
          history: [
            {
              id: "104",
              messagesAdded: [{ message: { id: "msg-1", threadId: "t-1", labelIds: ["INBOX"] } }],
            },
          ],
        });
      }
      if (href.includes("/messages/msg-1?")) {
        return jsonResponse({
          id: "msg-1",
          threadId: "t-1",
          labelIds: ["INBOX", "UNREAD"],
          snippet: "Your invoice is ready",
          payload: {
            headers: [
              { name: "From", value: "billing@acme.test" },
              { name: "To", value: "alice@example.test" },
              { name: "Subject", value: "Invoice #42" },
            ],
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const provider = new GmailTriggerProvider(config, {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    const rawBody = JSON.stringify({
      message: {
        data: Buffer.from(
          JSON.stringify({ emailAddress: "alice@example.test", historyId: "105" }),
        ).toString("base64"),
      },
    });

    expect(
      await provider.verifyAndParseWebhook({
        rawBody,
        headers: new Headers(),
        loadAccounts: async () => [],
      }),
    ).toEqual({ kind: "unauthorized" });

    const validJwt = signPushJwt({
      iss: "https://accounts.google.com",
      aud: config.pushAudience,
      email: config.pushServiceAccount,
      email_verified: true,
      iat: Math.floor(now / 1000) - 10,
      exp: Math.floor(now / 1000) + 300,
    });

    const outcome = await provider.verifyAndParseWebhook({
      rawBody,
      headers: new Headers({ authorization: `Bearer ${validJwt}` }),
      loadAccounts: async (email) => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: email,
          credentials: { refreshToken: "rt-1" },
          cursor: "99",
        },
      ],
    });

    expect(outcome).toMatchObject({
      kind: "events",
      cursorUpdates: [{ accountId: "acc-1", cursor: "105" }],
    });
    if (outcome.kind === "events") {
      expect(outcome.events).toHaveLength(1);
      expect(outcome.events[0]).toMatchObject({
        provider: "gmail",
        app: "gmail",
        event: "message.received",
        accountId: "acc-1",
        idempotencyKey: "gmail:acc-1:msg-1",
        fields: {
          from: "billing@acme.test",
          to: "alice@example.test",
          subject: "Invoice #42",
          labels: ["INBOX", "UNREAD"],
        },
      });
    }
  });

  it("resets cursor cleanly when Gmail returns 404 for an expired historyId", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href === "https://www.googleapis.com/oauth2/v3/certs")
        return jsonResponse({ keys: [JWK] });
      if (href === "https://oauth2.googleapis.com/token")
        return jsonResponse({ access_token: "at-1" });
      if (href.includes("/history?")) return new Response("expired", { status: 404 });
      return new Response("not found", { status: 404 });
    });

    const provider = new GmailTriggerProvider(config, {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    });
    const validJwt = signPushJwt({
      iss: "https://accounts.google.com",
      aud: config.pushAudience,
      email: config.pushServiceAccount,
      email_verified: true,
      iat: Math.floor(now / 1000) - 10,
      exp: Math.floor(now / 1000) + 300,
    });
    const rawBody = JSON.stringify({
      message: {
        data: Buffer.from(
          JSON.stringify({ emailAddress: "alice@example.test", historyId: "900" }),
        ).toString("base64"),
      },
    });
    const outcome = await provider.verifyAndParseWebhook({
      rawBody,
      headers: new Headers({ authorization: `Bearer ${validJwt}` }),
      loadAccounts: async () => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "alice@example.test",
          credentials: { refreshToken: "rt-1" },
          cursor: "10",
        },
      ],
    });
    expect(outcome).toEqual({
      kind: "events",
      events: [],
      cursorUpdates: [{ accountId: "acc-1", cursor: "900" }],
    });
  });

  it("caps messages per push and advances cursor only to the last fully processed history entry", async () => {
    const historyEntries = Array.from({ length: 26 }, (_, i) => ({
      id: String(200 + i),
      messagesAdded: [{ message: { id: `msg-${i}`, threadId: `t-${i}`, labelIds: ["INBOX"] } }],
    }));
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href === "https://www.googleapis.com/oauth2/v3/certs")
        return jsonResponse({ keys: [JWK] });
      if (href === "https://oauth2.googleapis.com/token")
        return jsonResponse({ access_token: "at-1" });
      if (href.includes("/history?")) {
        return jsonResponse({ historyId: "999", history: historyEntries });
      }
      const match = href.match(/\/messages\/(msg-\d+)\?/);
      if (match) {
        return jsonResponse({
          id: match[1],
          labelIds: ["INBOX"],
          payload: { headers: [{ name: "Subject", value: `Subj ${match[1]}` }] },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const provider = new GmailTriggerProvider(config, {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    });
    const validJwt = signPushJwt({
      iss: "https://accounts.google.com",
      aud: config.pushAudience,
      email: config.pushServiceAccount,
      email_verified: true,
      iat: Math.floor(now / 1000) - 10,
      exp: Math.floor(now / 1000) + 300,
    });
    const rawBody = JSON.stringify({
      message: {
        data: Buffer.from(
          JSON.stringify({ emailAddress: "alice@example.test", historyId: "999" }),
        ).toString("base64"),
      },
    });

    const outcome = await provider.verifyAndParseWebhook({
      rawBody,
      headers: new Headers({ authorization: `Bearer ${validJwt}` }),
      loadAccounts: async () => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "alice@example.test",
          credentials: { refreshToken: "rt-1" },
          cursor: "199",
        },
      ],
    });

    expect(outcome.kind).toBe("events");
    if (outcome.kind !== "events") return;
    expect(outcome.events).toHaveLength(25);
    expect(outcome.cursorUpdates).toEqual([{ accountId: "acc-1", cursor: "224" }]);
  });
});
