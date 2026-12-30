import { createHmac } from "node:crypto";
import type {
  AdapterContext,
  MessagingInboundEvent,
  MessagingOutboundStatus,
  SecretStore,
} from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  ChatSdkMessagingSurface,
  MessagingSendError,
} from "../../../messaging/chat-sdk-surface.js";
import { DeploymentMessagingSettings } from "../../../messaging/deployment-messaging-settings.js";
import { DeploymentMessagingSurface } from "../../../messaging/deployment-messaging-surface.js";
import {
  applyMessagingOutboundStatus,
  consumeEarlyDeliveryReceipt,
} from "../../../messaging/messaging-delivery-status.js";
import {
  messagingPlatformsFromEnv,
  splitOutboundBody,
} from "../../../messaging/messaging-platforms.js";
import {
  clampLinqIdempotencyKey,
  gsm7SeptetLength,
  isGsm7Text,
  LINQ_GSM7_LIMIT,
  LINQ_UCS2_LIMIT,
  linqOutbound,
  normalizeE164,
  parseLinqStatuses,
} from "./linq-helpers.js";
import { createLinqPlatform, linqDeploymentCodec } from "./linq-messaging.js";

const SIGNING_KEY_RAW = Buffer.from("linq-test-signing-secret-bytes-32!");
const SIGNING_SECRET = `whsec_${SIGNING_KEY_RAW.toString("base64")}`;
const LINE_NUMBER = "+15550008888";

const context: AdapterContext = {
  operationId: "op-linq-1",
  traceId: "trace-linq-1",
  spaceId: "ws-1",
  userId: "user-1",
  signal: new AbortController().signal,
};

function signStandardWebhook(
  body: string,
  options: { id?: string; timestamp?: number; secret?: Buffer } = {},
): Request {
  const id = options.id ?? `msg_${Math.random().toString(36).slice(2)}`;
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", options.secret ?? SIGNING_KEY_RAW)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return new Request("https://api.example.test/api/v1/messaging/webhook/linq", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
    body,
  });
}

function inboundPayload(overrides: Record<string, unknown> = {}) {
  return {
    api_version: "v3",
    webhook_version: "2026-02-03",
    event_id: "evt-1",
    event_type: "message.received",
    created_at: "2026-11-05T10:00:00.000Z",
    data: {
      id: "linq-msg-1",
      direction: "inbound",
      service: "iMessage",
      sent_at: "2026-11-05T09:59:58.000Z",
      received_at: "2026-11-05T09:59:59.000Z",
      chat: {
        id: "chat-1",
        is_group: false,
        owner_handle: { id: "owner-uuid", handle: LINE_NUMBER, is_me: true, service: "iMessage" },
      },
      sender_handle: {
        id: "sender-uuid-do-not-use",
        handle: "+1 (555) 123-4567",
        is_me: false,
        service: "iMessage",
      },
      parts: [{ type: "text", value: "Hello Rakazo" }],
      ...overrides,
    },
  };
}

function buildSurface(fetchImpl?: typeof globalThis.fetch) {
  const platform = createLinqPlatform(
    {
      apiKey: "linq-api-key",
      signingSecret: SIGNING_SECRET,
      phoneNumber: LINE_NUMBER,
      baseUrl: "https://linq.example.test",
    },
    fetchImpl ? { linqTransport: { baseURL: "https://linq.example.test", fetch: fetchImpl } } : {},
  );
  return new ChatSdkMessagingSurface([platform]);
}

describe("Linq texting helpers", () => {
  it("normalizes strict E.164 phone numbers and rejects malformed handles", () => {
    expect(normalizeE164(" +1 (555) 123-4567 ")).toBe("+15551234567");
    expect(normalizeE164("+33 6 12 34 56 78")).toBe("+33612345678");
    expect(normalizeE164("15551234567")).toBeNull();
    expect(normalizeE164("user@example.com")).toBeNull();
    expect(normalizeE164("+0123456789")).toBeNull();
    expect(normalizeE164("")).toBeNull();
  });

  it("splits long replies using SMS-safe GSM-7 and UCS-2 budgets without breaking emoji", () => {
    const gsm = `${"a".repeat(1200)}\n\n${"b".repeat(1200)}`;
    expect(isGsm7Text(gsm)).toBe(true);
    const gsmParts = splitOutboundBody(linqOutbound, gsm);
    expect(gsmParts).toEqual(["a".repeat(1200), "b".repeat(1200)]);
    expect(gsmParts.every((part) => gsm7SeptetLength(part) <= LINQ_GSM7_LIMIT)).toBe(true);

    // GSM-7 extension characters (€, ^, etc.) consume 2 septets each on the wire.
    const extHeavy = "€".repeat(1_000);
    expect(isGsm7Text(extHeavy)).toBe(true);
    const extParts = splitOutboundBody(linqOutbound, extHeavy);
    expect(extParts.length).toBeGreaterThan(1);
    expect(extParts.join("")).toBe(extHeavy);
    expect(extParts.every((part) => gsm7SeptetLength(part) <= LINQ_GSM7_LIMIT)).toBe(true);

    // Literal Markdown characters are preserved verbatim without escaping or dropping definitions.
    const literal = `[ref][1]\n\n${"a".repeat(LINQ_GSM7_LIMIT)}\n\n[1]: https://example.test`;
    const literalParts = splitOutboundBody(linqOutbound, literal);
    expect(literalParts.length).toBeGreaterThan(1);
    expect(literalParts.some((part) => part.includes("[1]: https://example.test"))).toBe(true);
    expect(literalParts.some((part) => part.includes("[ref][1]"))).toBe(true);

    // Plaintext http:// baseUrl overrides are rejected to keep the Linq API key encrypted in transit.
    expect(() =>
      linqDeploymentCodec.parse({
        provider: "linq",
        enabled: true,
        apiKey: "linq-api-key",
        signingSecret: SIGNING_SECRET,
        phoneNumber: LINE_NUMBER,
        baseUrl: "http://insecure.example.test",
      }),
    ).toThrow(/https/);

    const unicode = `${"a".repeat(LINQ_UCS2_LIMIT - 1)}😀${"b".repeat(LINQ_UCS2_LIMIT)}`;
    expect(isGsm7Text(unicode)).toBe(false);
    const unicodeParts = splitOutboundBody(linqOutbound, unicode);
    expect(unicodeParts.length).toBeGreaterThan(1);
    expect(unicodeParts.join("")).toBe(unicode);
    expect(
      unicodeParts.every(
        (part) => part.length <= LINQ_UCS2_LIMIT && !/[\uD800-\uDFFF]/u.test(part),
      ),
    ).toBe(true);

    // Long whitespace runs never emit blank chunks.
    const spaced = `Hello${" ".repeat(LINQ_GSM7_LIMIT * 2)}World`;
    const spacedParts = splitOutboundBody(linqOutbound, spaced);
    expect(spacedParts.every((part) => part.trim().length > 0)).toBe(true);
    expect(spacedParts[0]).toContain("Hello");
    expect(spacedParts.at(-1)).toContain("World");

    // Spaces/newlines followed by combining marks do not detach the accent mark onto the next part.
    const combining = `${"a".repeat(500)} \u0301${"b".repeat(300)}`;
    const combiningParts = splitOutboundBody(linqOutbound, combining);
    expect(combiningParts.every((part) => !/^\p{M}/u.test(part))).toBe(true);

    // An oversized single grapheme cluster is sliced within budget without splitting surrogates.
    const giantCluster = `a${"\u0301".repeat(LINQ_UCS2_LIMIT + 50)}`;
    const clusterParts = splitOutboundBody(linqOutbound, giantCluster);
    expect(clusterParts.length).toBeGreaterThan(1);
    expect(clusterParts.every((part) => part.length <= LINQ_UCS2_LIMIT)).toBe(true);
    expect(clusterParts.join("")).toBe(giantCluster);
  });

  it("clamps idempotency keys deterministically to 255 characters", () => {
    expect(clampLinqIdempotencyKey("short-key")).toBe("short-key");
    const longKey = `outbox:${"x".repeat(300)}`;
    const clamped = clampLinqIdempotencyKey(longKey);
    expect(clamped.length).toBeLessThanOrEqual(255);
    expect(clamped).toBe(clampLinqIdempotencyKey(longKey));
  });

  it("parses signed Linq delivery status events including message.failed message_id and error code", () => {
    expect(
      parseLinqStatuses(
        {
          event_type: "message.delivered",
          data: {
            id: "msg-1",
            service: "RCS",
            chat: { owner_handle: { handle: LINE_NUMBER } },
          },
        },
        LINE_NUMBER,
      ),
    ).toEqual([
      {
        type: "status",
        provider: "linq",
        handle: "msg-1",
        status: "DELIVERED",
        transport: "RCS",
      },
    ]);

    expect(
      parseLinqStatuses(
        {
          event_type: "message.failed",
          data: {
            message_id: "msg-2",
            service: "SMS",
            code: 30005,
            chat: { owner_handle: { handle: LINE_NUMBER } },
          },
        },
        LINE_NUMBER,
      ),
    ).toEqual([
      {
        type: "status",
        provider: "linq",
        handle: "msg-2",
        status: "FAILED",
        transport: "SMS",
        errorCode: "30005",
      },
    ]);

    // Events for another configured line are ignored.
    expect(
      parseLinqStatuses(
        {
          event_type: "message.delivered",
          data: {
            id: "msg-other",
            chat: { owner_handle: { handle: "+15559990000" } },
          },
        },
        LINE_NUMBER,
      ),
    ).toEqual([]);
  });
});

describe("Linq texting webhook intake", () => {
  it("rejects forged webhook signatures with 401 and delivers valid signed DMs", async () => {
    const surface = buildSurface();
    const events: MessagingInboundEvent[] = [];
    surface.onInbound(async (event) => {
      events.push(event);
    });

    const body = JSON.stringify(inboundPayload());
    const forged = signStandardWebhook(body, {
      secret: Buffer.from("wrong-secret-key-bytes-32-chars!"),
    });
    const rejected = await surface.handleWebhook("linq", forged)!;
    expect(rejected.status).toBe(401);
    expect(events).toEqual([]);

    const valid = await surface.handleWebhook("linq", signStandardWebhook(body))!;
    expect(valid.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "message",
      provider: "linq",
      threadId: "linq:chat-1",
      handle: "linq-msg-1",
      from: "+15551234567",
      content: "Hello Rakazo",
      transport: "iMessage",
      isDirect: true,
      sentAt: new Date("2026-11-05T09:59:58.000Z"),
    });
  });

  it("drops wrong-line messages, outbound echoes, and non-E.164 senders", async () => {
    const surface = buildSurface();
    const events: MessagingInboundEvent[] = [];
    surface.onInbound(async (event) => {
      events.push(event);
    });

    const droppedPayloads = [
      // Wrong line
      inboundPayload({
        id: "msg-wrong-line",
        chat: {
          id: "chat-other",
          is_group: false,
          owner_handle: { handle: "+15559990000", is_me: true },
        },
      }),
      // Missing owner handle fails closed (never routed to a bot)
      inboundPayload({
        id: "msg-missing-owner",
        chat: {
          id: "chat-no-owner",
          is_group: false,
        },
      }),
      // Outbound echo
      inboundPayload({ id: "msg-echo", direction: "outbound" }),
      // Non-E.164 sender (email handle)
      inboundPayload({
        id: "msg-email",
        sender_handle: { id: "email-uuid", handle: "person@icloud.com", is_me: false },
      }),
    ];

    for (const payload of droppedPayloads) {
      const response = await surface.handleWebhook(
        "linq",
        signStandardWebhook(JSON.stringify(payload)),
      )!;
      expect(response.status).toBe(200);
    }
    expect(events).toEqual([]);
  });

  it("delivers signed group chats with metadata, live roster/name lookup, and HTTPS inbound media", async () => {
    const chatFetchCalls: string[] = [];
    const responses = [
      {
        id: "chat-group-lookup",
        display_name: "Weekend Crew",
        is_group: true,
        handles: [
          { handle: LINE_NUMBER, is_me: true },
          { handle: "+15551234567", is_me: false },
          { handle: "+15559998888", is_me: false },
        ],
        created_at: "2026-11-05T09:00:00.000Z",
        updated_at: "2026-11-05T09:00:00.000Z",
        is_archived: false,
        health_status: { status: "HEALTHY", doc_url: "", updated_at: "2026-11-05T09:00:00.000Z" },
      },
      {
        id: "chat-group-lookup",
        display_name: "Weekend Crew",
        is_group: true,
        handles: [
          { handle: LINE_NUMBER, is_me: true },
          { handle: "+15551234567", is_me: false },
        ],
        created_at: "2026-11-05T09:00:00.000Z",
        updated_at: "2026-11-05T09:05:00.000Z",
        is_archived: false,
        health_status: { status: "HEALTHY", doc_url: "", updated_at: "2026-11-05T09:00:00.000Z" },
      },
    ];
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      chatFetchCalls.push(url);
      return Response.json(responses.shift() ?? {});
    };

    const surface = buildSurface(fetchImpl);
    const events: MessagingInboundEvent[] = [];
    surface.onInbound(async (event) => {
      events.push(event);
    });

    // Group chat with inline display_name, roster handles, and HTTPS + insecure media parts.
    const inlineGroup = inboundPayload({
      id: "msg-group-inline",
      chat: {
        id: "chat-group-inline",
        is_group: true,
        display_name: "Family",
        owner_handle: { handle: LINE_NUMBER, is_me: true },
        handles: [
          { handle: LINE_NUMBER, is_me: true },
          { handle: "+1 (555) 123-4567", is_me: false },
          { handle: "+15552223333", is_me: false },
        ],
      },
      parts: [
        { type: "text", value: "Check this out" },
        {
          type: "media",
          id: "media-https",
          url: "https://cdn.linqapp.example.test/photo.jpg",
          filename: "photo.jpg",
          mime_type: "image/jpeg",
          size_bytes: 1234,
        },
        {
          type: "media",
          id: "media-http",
          url: "http://insecure.example.test/bad.jpg",
          filename: "bad.jpg",
          mime_type: "image/jpeg",
        },
      ],
    });
    const inlineRes = await surface.handleWebhook(
      "linq",
      signStandardWebhook(JSON.stringify(inlineGroup)),
    )!;
    expect(inlineRes.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "message",
      provider: "linq",
      threadId: "linq:chat-group-inline",
      handle: "msg-group-inline",
      isDirect: false,
      from: "+15551234567",
      channelName: "Family",
      participants: ["+15551234567", "+15552223333"],
      rosterAt: new Date("2026-11-05T09:59:58.000Z"),
      transport: "iMessage",
    });
    expect(events[0]?.type === "message" ? events[0].attachments?.map((a) => a.name) : []).toEqual([
      "photo.jpg",
    ]);
    expect(chatFetchCalls).toEqual([]);

    // Group chat without inline roster/name fetches fresh membership via GET /v3/chats/{chatId}
    // so removed members disappear from the roster on subsequent messages.
    for (const id of ["msg-group-1", "msg-group-2"]) {
      const res = await surface.handleWebhook(
        "linq",
        signStandardWebhook(
          JSON.stringify(
            inboundPayload({
              id,
              chat: {
                id: "chat-group-lookup",
                is_group: true,
                owner_handle: { handle: LINE_NUMBER, is_me: true },
              },
            }),
          ),
        ),
      )!;
      expect(res.status).toBe(200);
    }
    expect(events[1]).toMatchObject({
      isDirect: false,
      threadId: "linq:chat-group-lookup",
      channelName: "Weekend Crew",
      participants: ["+15551234567", "+15559998888"],
    });
    expect(events[1]?.type === "message" ? events[1].rosterAt?.getTime() : 0).toBeGreaterThan(
      new Date("2026-11-05T09:59:58.000Z").getTime(),
    );
    expect(events[2]).toMatchObject({
      isDirect: false,
      threadId: "linq:chat-group-lookup",
      channelName: "Weekend Crew",
      participants: ["+15551234567"],
    });
    expect(chatFetchCalls).toEqual([
      "https://linq.example.test/v3/chats/chat-group-lookup",
      "https://linq.example.test/v3/chats/chat-group-lookup",
    ]);
  });

  it("handles concurrent texts, replay after restart, and retry after sink failure", async () => {
    const first = buildSurface();
    const firstEvents: MessagingInboundEvent[] = [];
    let failOnce = true;
    first.onInbound(async (event) => {
      if (event.type === "message" && event.handle === "msg-retry" && failOnce) {
        failOnce = false;
        throw new Error("transient db error");
      }
      firstEvents.push(event);
    });

    // Two fast consecutive texts in the same chat both arrive.
    const [r1, r2] = await Promise.all([
      first.handleWebhook(
        "linq",
        signStandardWebhook(
          JSON.stringify(inboundPayload({ id: "msg-a", parts: [{ type: "text", value: "one" }] })),
        ),
      )!,
      first.handleWebhook(
        "linq",
        signStandardWebhook(
          JSON.stringify(inboundPayload({ id: "msg-b", parts: [{ type: "text", value: "two" }] })),
        ),
      )!,
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(firstEvents.map((e) => (e.type === "message" ? e.handle : ""))).toEqual(
      expect.arrayContaining(["msg-a", "msg-b"]),
    );

    // Sink failure returns 500 and clears dedupe key so Linq's retry succeeds.
    const retryBody = JSON.stringify(inboundPayload({ id: "msg-retry" }));
    const failed = await first.handleWebhook("linq", signStandardWebhook(retryBody))!;
    expect(failed.status).toBe(500);
    const retried = await first.handleWebhook("linq", signStandardWebhook(retryBody))!;
    expect(retried.status).toBe(200);
    expect(firstEvents.some((e) => e.type === "message" && e.handle === "msg-retry")).toBe(true);

    // Replay on a fresh surface after restart yields the exact same provider message handle.
    const second = buildSurface();
    const secondEvents: MessagingInboundEvent[] = [];
    second.onInbound(async (event) => {
      secondEvents.push(event);
    });
    const replayed = await second.handleWebhook("linq", signStandardWebhook(retryBody))!;
    expect(replayed.status).toBe(200);
    expect(secondEvents).toEqual([
      expect.objectContaining({ type: "message", provider: "linq", handle: "msg-retry" }),
    ]);
  });

  it("emits signed delivery status events without leaking forged ones", async () => {
    const surface = buildSurface();
    const statuses: MessagingOutboundStatus[] = [];
    surface.onInbound(async (event) => {
      if (event.type === "status") statuses.push(event);
    });

    const statusBody = JSON.stringify({
      event_type: "message.delivered",
      data: {
        id: "out-msg-1",
        service: "iMessage",
        chat: { owner_handle: { handle: LINE_NUMBER } },
      },
    });
    const bad = await surface.handleWebhook(
      "linq",
      signStandardWebhook(statusBody, { secret: Buffer.from("forged-secret-key-bytes-32-chars") }),
    )!;
    expect(bad.status).toBe(401);
    expect(statuses).toEqual([]);

    const ok = await surface.handleWebhook("linq", signStandardWebhook(statusBody))!;
    expect(ok.status).toBe(200);
    expect(statuses).toEqual([
      {
        type: "status",
        provider: "linq",
        handle: "out-msg-1",
        status: "DELIVERED",
        transport: "iMessage",
      },
    ]);
  });
});

describe("Linq texting outbound sends", () => {
  it("forwards idempotency_key, bounds retries to 0, injects configured from line, and classifies errors", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const responses: Array<() => Response> = [
      // 1. Existing chat send
      () =>
        Response.json({
          chat_id: "chat-1",
          message: {
            id: "sent-1",
            service: "iMessage",
            parts: [{ type: "text", value: "hi" }],
          },
        }),
      // 2. First openDM send via pending thread -> /v3/messages
      () =>
        Response.json({
          chat_id: "chat-new",
          message: {
            id: "sent-2",
            service: "SMS",
            parts: [{ type: "text", value: "hello" }],
          },
        }),
      // 3. 429 with Retry-After (retryable, no SDK internal retry)
      () =>
        new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "retry-after": "17" },
        }),
      // 4. 422 permanent refusal
      () => new Response(JSON.stringify({ error: "invalid recipient" }), { status: 422 }),
      // 5. 500 server failure (retryable, no SDK internal retry)
      () => new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
    ];

    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      const next = responses.shift();
      if (!next) throw new Error(`Unexpected fetch to ${url}`);
      return next();
    };

    const surface = buildSurface(fetchImpl);
    const first = await surface.sendToThread(
      { threadId: "linq:chat-1", body: "hi", idempotencyKey: "outbox-row-1" },
      context,
    );
    expect(first).toEqual({ handle: "sent-1", transport: "iMessage" });
    expect(calls[0]?.url).toBe("https://linq.example.test/v3/chats/chat-1/messages");
    expect((calls[0]!.body.message as Record<string, unknown>).idempotency_key).toBe(
      "outbox-row-1",
    );

    const pendingThread = await surface.openDirectThread("linq", "+15551234567", context);
    expect(pendingThread).toBe("linq:pending:+15551234567");
    const second = await surface.sendToThread(
      { threadId: pendingThread, body: "hello", idempotencyKey: "outbox-row-2" },
      context,
    );
    expect(second).toEqual({ handle: "sent-2", transport: "SMS" });
    expect(calls[1]?.url).toBe("https://linq.example.test/v3/messages");
    expect(calls[1]?.body.from).toBe(LINE_NUMBER);
    expect((calls[1]!.body.message as Record<string, unknown>).idempotency_key).toBe(
      "outbox-row-2",
    );

    // 429 honors Retry-After and is NOT retried inside the SDK (call count increases by 1).
    let rateLimited: unknown;
    try {
      await surface.sendToThread(
        { threadId: "linq:chat-1", body: "retry me", idempotencyKey: "outbox-row-3" },
        context,
      );
    } catch (error) {
      rateLimited = error;
    }
    expect(rateLimited).toBeInstanceOf(MessagingSendError);
    expect((rateLimited as MessagingSendError).permanent).toBe(false);
    expect((rateLimited as MessagingSendError).retryAfterMs).toBe(17_000);
    expect(calls).toHaveLength(3);

    // 422 is permanent.
    let refused: unknown;
    try {
      await surface.sendToThread(
        { threadId: "linq:chat-1", body: "bad", idempotencyKey: "outbox-row-4" },
        context,
      );
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(MessagingSendError);
    expect((refused as MessagingSendError).permanent).toBe(true);
    expect(calls).toHaveLength(4);

    // 500 is retryable and hits the wire once (maxRetries: 0).
    let serverErr: unknown;
    try {
      await surface.sendToThread(
        { threadId: "linq:chat-1", body: "500", idempotencyKey: "outbox-row-5" },
        context,
      );
    } catch (error) {
      serverErr = error;
    }
    expect(serverErr).toBeInstanceOf(MessagingSendError);
    expect((serverErr as MessagingSendError).permanent).toBe(false);
    expect(calls).toHaveLength(5);
  });

  it("reconciles early delivery receipts separately from API acceptance", async () => {
    const receipts = new Map<
      string,
      {
        id: string;
        provider: string;
        handle: string;
        status: string;
        transport: string | null;
        errorCode: string | null;
        occurredAt: Date;
      }
    >();

    const db = {
      messagingOutbound: {
        findMany: vi.fn(async () => []),
      },
      messagingDeliveryReceipt: {
        findUnique: vi.fn(
          async ({ where }: { where: { provider_handle: { provider: string; handle: string } } }) =>
            receipts.get(`${where.provider_handle.provider}:${where.provider_handle.handle}`) ??
            null,
        ),
        create: vi.fn(
          async ({
            data,
          }: {
            data: {
              provider: string;
              handle: string;
              status: string;
              transport: string | null;
              errorCode: string | null;
              occurredAt: Date;
            };
          }) => {
            const entry = { id: `rcpt-${receipts.size + 1}`, ...data };
            receipts.set(`${data.provider}:${data.handle}`, entry);
            return entry;
          },
        ),
        update: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { id: string };
            data: Partial<{
              status: string;
              transport: string | null;
              errorCode: string | null;
              occurredAt: Date;
            }>;
          }) => {
            for (const [key, entry] of receipts) {
              if (entry.id === where.id) {
                const updated = { ...entry, ...data };
                receipts.set(key, updated);
                return updated;
              }
            }
            throw new Error("missing receipt");
          },
        ),
        delete: vi.fn(async ({ where }: { where: { id: string } }) => {
          for (const [key, entry] of receipts) {
            if (entry.id === where.id) {
              receipts.delete(key);
              return entry;
            }
          }
          throw new Error("missing receipt");
        }),
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
    };

    // Early delivered webhook arrives before the API send response returns.
    await applyMessagingOutboundStatus(db as never, {
      type: "status",
      provider: "linq",
      handle: "linq-early-1",
      status: "DELIVERED",
      transport: "iMessage",
    });
    expect(receipts.get("linq:linq-early-1")?.status).toBe("delivered");

    // Out-of-order SENT webhook after DELIVERED does not regress buffered receipt.
    await applyMessagingOutboundStatus(db as never, {
      type: "status",
      provider: "linq",
      handle: "linq-early-1",
      status: "SENT",
    });
    expect(receipts.get("linq:linq-early-1")?.status).toBe("delivered");

    // Now the API send finishes and records accepted; reconciling upgrades it to delivered.
    const reconciled = await consumeEarlyDeliveryReceipt(db as never, {
      provider: "linq",
      handle: "linq-early-1",
      transport: "SMS",
    });
    expect(reconciled.status).toBe("sent");
    expect(reconciled.deliveryStatus).toBe("delivered");
    expect(reconciled.deliveryTransport).toBe("iMessage");
    expect(reconciled.deliveredAt).toBeInstanceOf(Date);
    expect(receipts.size).toBe(0);
  });
});

describe("Linq deployment-owned encrypted lifecycle", () => {
  it("supports encrypted save, live pause (404 webhook + held send), and re-enable on the same line", async () => {
    const rows = new Map<string, { id: string; ciphertext: string }>();
    const secretMap = new Map<string, string>();
    const secrets: SecretStore = {
      isRemote: () => false,
      redact: (text) => text,
      start: async () => {},
      onChange: () => () => {},
      close: async () => {},
      describe: () => ({
        id: "mem",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { rotate: false },
      }),
      put: async (plaintext) => {
        const ref = `enc:${secretMap.size + 1}`;
        secretMap.set(ref, plaintext);
        return { id: ref, ref, ciphertext: ref };
      },
      load: async (ciphertext) => {
        const value = secretMap.get(ciphertext);
        if (!value) throw new Error("missing secret");
        return value;
      },
      delete: async (ref) => {
        secretMap.delete(ref);
      },
    };
    const prisma = {
      integrationProviderConfig: {
        findUnique: async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null,
        upsert: async ({
          where,
          create,
          update,
        }: {
          where: { id: string };
          create: { id: string; ciphertext: string };
          update: { ciphertext: string };
        }) => {
          const next = rows.has(where.id) ? { id: where.id, ...update } : create;
          rows.set(where.id, next);
          return next;
        },
        delete: async ({ where }: { where: { id: string } }) => {
          rows.delete(where.id);
        },
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    };
    const jobs = { enqueue: vi.fn(async () => {}), deleteByKey: vi.fn(async () => {}) };

    const settings = new DeploymentMessagingSettings(prisma as never, secrets, [
      linqDeploymentCodec,
    ]);
    const saved = await settings.save(
      "linq",
      {
        provider: "linq",
        enabled: true,
        apiKey: "linq-live-key",
        signingSecret: SIGNING_SECRET,
        phoneNumber: LINE_NUMBER,
        baseUrl: "https://linq.example.test",
      },
      context,
      jobs as never,
    );
    expect(saved).toEqual({
      provider: "linq",
      configured: true,
      enabled: true,
      address: LINE_NUMBER,
    });
    expect(JSON.stringify(saved)).not.toContain("linq-live-key");
    expect(JSON.stringify(saved)).not.toContain(SIGNING_SECRET);

    const fetchMock: typeof globalThis.fetch = async () =>
      Response.json({ chat_id: "chat-1", message: { id: "sent-live", service: "iMessage" } });
    const surface = new DeploymentMessagingSurface(settings, {
      linqTransport: { baseURL: "https://linq.example.test", fetch: fetchMock },
    });
    const received: MessagingInboundEvent[] = [];
    surface.onInbound(async (event) => {
      received.push(event);
    });

    const signed = () =>
      signStandardWebhook(JSON.stringify(inboundPayload({ id: `m-${Math.random()}` })));

    // Enabled: webhook 200 and send succeeds.
    expect((await surface.handleWebhook("linq", signed()))?.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(
      await surface.sendToThread(
        { threadId: "linq:chat-1", body: "active", idempotencyKey: "k1" },
        context,
      ),
    ).toEqual({ handle: "sent-live", transport: "iMessage" });

    // Pause: webhook returns 404 and send throws paused=true so outbox holds it.
    await settings.setEnabled("linq", false, context, jobs as never);
    expect((await surface.handleWebhook("linq", signed()))?.status).toBe(404);
    let pausedError: unknown;
    try {
      await surface.sendToThread(
        { threadId: "linq:chat-1", body: "while paused", idempotencyKey: "k2" },
        context,
      );
    } catch (error) {
      pausedError = error;
    }
    expect(pausedError).toBeInstanceOf(MessagingSendError);
    expect((pausedError as MessagingSendError).paused).toBe(true);
    expect((pausedError as MessagingSendError).permanent).toBe(false);

    // Re-enable on the same line: webhook 200 and sends resume immediately without restart.
    await settings.setEnabled("linq", true, context, jobs as never);
    expect((await surface.handleWebhook("linq", signed()))?.status).toBe(200);
    expect(received).toHaveLength(2);
    expect(
      await surface.sendToThread(
        { threadId: "linq:chat-1", body: "resumed", idempotencyKey: "k3" },
        context,
      ),
    ).toEqual({ handle: "sent-live", transport: "iMessage" });
  });

  it("mounts with unified iMessage capabilities from environment variables", () => {
    const [platform] = messagingPlatformsFromEnv({
      linqApiKey: "linq-api-key",
      linqSigningSecret: SIGNING_SECRET,
      linqPhoneNumber: LINE_NUMBER,
    });
    expect(platform?.provider).toBe("linq");
    expect(platform?.address).toBe(LINE_NUMBER);
    expect(platform?.capabilities).toEqual({
      direct: true,
      groups: true,
      receipt: "typing",
      files: true,
    });
  });
});
