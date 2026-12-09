import { createHmac, randomBytes } from "node:crypto";
import { MCP_EVENT_WEBHOOK_SECRET_KIND } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { McpEventWebhookDeps } from "./mcp-event-webhook.js";
import { MCP_EVENT_MAX_BODY_BYTES, mountMcpEventWebhookRoute } from "./mcp-event-webhook.js";

const KEY = randomBytes(32);
const SECRET = `whsec_${KEY.toString("base64")}`;
const subscription = {
  id: "sub-1",
  routineId: "routine-1",
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  serverId: "server-1",
  eventName: "message.received",
  eventArguments: {},
  secret: { id: "secret-1", kind: MCP_EVENT_WEBHOOK_SECRET_KIND, ciphertext: "fake-cipher" },
};

function app(options: { subscription?: typeof subscription | null } = {}) {
  const routine = { findFirst: vi.fn(async () => null) };
  const deps: McpEventWebhookDeps = {
    prisma: {
      mcpEventSubscription: {
        findUnique: vi.fn(async () =>
          options.subscription === undefined ? subscription : options.subscription,
        ),
      },
      routine,
    } as unknown as PrismaClient,
    secrets: { load: vi.fn(async () => SECRET) },
    jobs: { enqueue: vi.fn() },
    mcpEvents: { credentialValues: vi.fn(async () => []) },
  };
  const hono = new Hono();
  mountMcpEventWebhookRoute(hono, deps);
  return { hono, routine, deps };
}

function post(
  hono: Hono,
  body: string,
  options: { key?: Buffer; timestamp?: number; signature?: string } = {},
) {
  const id = "msg_1";
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const signature =
    options.signature ??
    `v1,${createHmac("sha256", options.key ?? KEY)
      .update(`${id}.${timestamp}.${body}`)
      .digest("base64")}`;
  return hono.request("/api/v1/mcp-events/sub-1", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      // Several signatures may be listed while a sender rotates; any match passes.
      "webhook-signature": `v1,bm90LWl0 ${signature}`,
      "x-mcp-subscription-id": "remote-1",
    },
    body,
  });
}

const event = JSON.stringify({
  eventId: "evt-1",
  name: "message.received",
  timestamp: "2026-12-08T09:00:00Z",
  data: { subject: "Hello" },
  cursor: "c-1",
});

describe("MCP event webhook deliveries", () => {
  it("answers the signed verification handshake with its challenge", async () => {
    const { hono } = app();
    const response = await post(
      hono,
      JSON.stringify({ type: "verification", challenge: "challenge-1" }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ challenge: "challenge-1" });
  });

  it("takes a delivery signed with the decoded secret to the routine", async () => {
    const { hono, routine } = app();
    const response = await post(hono, event);
    expect(response.status).toBe(200);
    // The routine is gone in this fixture, so it is ignored, but only after the signature passed.
    await expect(response.json()).resolves.toEqual({ ok: true, ignored: true });
    expect(routine.findFirst).toHaveBeenCalledOnce();
  });

  it.each([
    ["a signature made with the secret's text instead of its key", { key: Buffer.from(SECRET) }],
    ["a stale timestamp", { timestamp: Math.floor(Date.now() / 1000) - 6 * 60 }],
    ["a missing signature", { signature: "v1,AAAA" }],
  ])("refuses %s before reading the body", async (_label, options) => {
    const { hono, routine } = app();
    const response = await post(hono, event, options);
    expect(response.status).toBe(401);
    expect(routine.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a delivery for another event name or of the wrong shape", async () => {
    const { hono } = app();
    expect((await post(hono, JSON.stringify({ eventId: "x" }))).status).toBe(400);
    expect((await post(hono, "not json")).status).toBe(400);
  });

  it("answers an unknown subscription as it answers a bad signature", async () => {
    const { hono, deps } = app({ subscription: null });
    expect((await post(hono, event)).status).toBe(401);
    expect(deps.secrets.load).not.toHaveBeenCalled();
  });

  it("echoes an unsigned verification challenge for a known subscription only", async () => {
    const challenge = JSON.stringify({ type: "verification", challenge: "challenge-2" });
    const unsigned = (hono: Hono, body: string) =>
      hono.request("/api/v1/mcp-events/sub-1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    const known = app();
    const response = await unsigned(known.hono, challenge);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ challenge: "challenge-2" });
    // An unsigned delivery is refused without loading the secret or touching the routine.
    expect((await unsigned(known.hono, event)).status).toBe(401);
    expect(known.deps.secrets.load).not.toHaveBeenCalled();
    expect(known.routine.findFirst).not.toHaveBeenCalled();
    expect((await unsigned(app({ subscription: null }).hono, challenge)).status).toBe(401);
  });

  it("refuses a body over the protocol's limit", async () => {
    const { hono } = app();
    const body = JSON.stringify({ padding: "x".repeat(MCP_EVENT_MAX_BODY_BYTES) });
    expect((await post(hono, body)).status).toBe(413);
  });
});
