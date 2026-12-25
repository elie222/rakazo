import { createHmac } from "node:crypto";
import type { AdapterContext, MessagingInboundEvent, SecretStore } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  ChatSdkMessagingSurface,
  MessagingSendError,
} from "../../../messaging/chat-sdk-surface.js";
import { deploymentMessagingCodecs } from "../../../messaging/deployment-messaging-codecs.js";
import { DeploymentMessagingSettings } from "../../../messaging/deployment-messaging-settings.js";
import { DeploymentMessagingSurface } from "../../../messaging/deployment-messaging-surface.js";
import { MessagingOutboundQueue } from "../../../messaging/messaging-outbound-queue.js";
import { splitOutboundBody } from "../../../messaging/messaging-platforms.js";
import {
  formatLinqWhatsAppIdempotencyKey,
  isPermanentLinqWhatsAppSendError,
  LINQ_WHATSAPP_TEXT_LIMIT,
  LINQ_WHATSAPP_WINDOW_MS,
  LinqWhatsAppApiError,
} from "./linq-whatsapp-adapter.js";
import {
  inferPermittedWhatsAppMarket,
  isWhatsAppRecipientEligible,
  parseWhatsAppAllowedMarkets,
  parseWhatsAppAllowedRecipients,
} from "./linq-whatsapp-eligibility.js";
import {
  createLinqWhatsAppPlatform,
  linqWhatsappDeploymentCodec,
  linqWhatsappOutbound,
} from "./linq-whatsapp-messaging.js";
import { parseLinqWhatsAppStatuses, verifyLinqWhatsAppWebhook } from "./linq-whatsapp-webhook.js";

const SECRET_A_RAW = Buffer.from("linq-whatsapp-signing-secret-a!!");
const SECRET_B_RAW = Buffer.from("linq-whatsapp-signing-secret-b!!");
const SECRET_A = `whsec_${SECRET_A_RAW.toString("base64")}`;
const SECRET_B = `whsec_${SECRET_B_RAW.toString("base64")}`;
const SHARED_LINE = "+33155500001";
const FRENCH_USER = "33612345678";
const BRAZIL_USER = "5511987654321";
const TURKEY_USER = "905321234567";
const US_USER = "15551234567";

const context: AdapterContext = {
  operationId: "op-wa-1",
  traceId: "trace-wa-1",
  spaceId: "ws-1",
  userId: "user-1",
  signal: new AbortController().signal,
};

function signWhatsAppWebhook(
  body: string,
  options: {
    id?: string;
    timestamp?: number;
    secrets?: Buffer[];
  } = {},
): Request {
  const id = options.id ?? `evt_${Math.random().toString(36).slice(2)}`;
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const keys = options.secrets ?? [SECRET_A_RAW];
  const signatures = keys
    .map((key) => {
      const sig = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
      return `v1,${sig}`;
    })
    .join(" ");
  return new Request("https://api.example.test/api/v1/messaging/webhook/linq-whatsapp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures,
    },
    body,
  });
}

function inboundWhatsAppEvent(
  overrides: {
    id?: string;
    customer?: string | undefined;
    customerKind?: string | undefined;
    chatId?: string;
    from?: string | undefined;
    createdAt?: string;
    parts?: unknown[];
    direction?: string;
  } = {},
) {
  const createdAt = overrides.createdAt ?? "2026-11-05T10:00:00.000Z";
  return {
    id: `acc-evt-${overrides.id ?? "1"}`,
    type: "message.received",
    timestamp: createdAt,
    data: {
      ...(overrides.customer !== undefined
        ? { customer: overrides.customer }
        : { customer: FRENCH_USER }),
      ...(overrides.customerKind !== undefined
        ? { customer_kind: overrides.customerKind }
        : { customer_kind: "phone_number" }),
      message: {
        id: overrides.id ?? "wmsg-1",
        chat_id: overrides.chatId ?? "wchat-1",
        direction: overrides.direction ?? "inbound",
        ...(overrides.from !== undefined ? { from: overrides.from } : { from: SHARED_LINE }),
        status: "received",
        created_at: createdAt,
        parts: overrides.parts ?? [{ type: "text", body: "Bonjour Rakazo" }],
      },
    },
  };
}

function buildWhatsAppSurface(
  options: {
    allowedMarkets?: string[];
    allowedRecipients?: string[];
    previousSigningSecret?: string;
    fetch?: typeof globalThis.fetch;
  } = {},
) {
  const platform = createLinqWhatsAppPlatform(
    {
      apiKey: "sk_live_whatsapp_secret_token",
      signingSecret: SECRET_A,
      previousSigningSecret: options.previousSigningSecret,
      phoneNumber: SHARED_LINE,
      allowedMarkets: options.allowedMarkets ?? ["EEA", "BR", "TR"],
      allowedRecipients: options.allowedRecipients,
      baseUrl: "https://whatsapp.linq.example.test/v1",
    },
    options.fetch
      ? {
          linqWhatsappTransport: {
            baseURL: "https://whatsapp.linq.example.test/v1",
            fetch: options.fetch,
          },
        }
      : {},
  );
  return new ChatSdkMessagingSurface([platform]);
}

describe("Linq WhatsApp eligibility & policy enforcement", () => {
  it("expands EEA, accepts BR/TR, and rejects unpermitted countries", () => {
    const markets = parseWhatsAppAllowedMarkets("EEA, BR, TR");
    expect(markets).toContain("FR");
    expect(markets).toContain("NO");
    expect(markets).toContain("IS");
    expect(markets).toContain("LI");
    expect(markets).toContain("BR");
    expect(markets).toContain("TR");
    expect(markets).not.toContain("GB");
    expect(markets).not.toContain("US");
    expect(markets).not.toContain("CH");

    expect(() => parseWhatsAppAllowedMarkets("US")).toThrow(/not eligible/);
    expect(() => parseWhatsAppAllowedMarkets("GB")).toThrow(/not eligible/);
    expect(() => parseWhatsAppAllowedMarkets("CH")).toThrow(/not eligible/);
    expect(() => parseWhatsAppAllowedMarkets("   ")).toThrow(/At least one/);
  });

  it("enforces Meta-permitted markets, phone_number kind, and optional pilot allowlist", () => {
    const allowedMarkets = new Set(parseWhatsAppAllowedMarkets(["EEA", "BR", "TR"]));
    expect(inferPermittedWhatsAppMarket(FRENCH_USER)).toBe("FR");
    expect(inferPermittedWhatsAppMarket(BRAZIL_USER)).toBe("BR");
    expect(inferPermittedWhatsAppMarket(TURKEY_USER)).toBe("TR");
    expect(inferPermittedWhatsAppMarket(US_USER)).toBeNull();
    expect(inferPermittedWhatsAppMarket("447700900123")).toBeNull();
    expect(inferPermittedWhatsAppMarket("41791234567")).toBeNull();

    // Permitted phone_number recipients pass.
    for (const customer of [FRENCH_USER, BRAZIL_USER, TURKEY_USER]) {
      expect(
        isWhatsAppRecipientEligible({ customer, customerKind: "phone_number", allowedMarkets }),
      ).toBe(true);
    }

    // Username identifiers, unknown kinds, and ineligible countries are blocked.
    expect(
      isWhatsAppRecipientEligible({
        customer: "US.13491208655302741918",
        customerKind: "username_identifier",
        allowedMarkets,
      }),
    ).toBe(false);
    expect(
      isWhatsAppRecipientEligible({
        customer: FRENCH_USER,
        customerKind: "username_identifier",
        allowedMarkets,
      }),
    ).toBe(false);
    expect(
      isWhatsAppRecipientEligible({
        customer: FRENCH_USER,
        customerKind: undefined,
        allowedMarkets,
      }),
    ).toBe(false);
    expect(
      isWhatsAppRecipientEligible({
        customer: US_USER,
        customerKind: "phone_number",
        allowedMarkets,
      }),
    ).toBe(false);

    // Optional pilot allowlist restricts further, and an explicit empty allowlist blocks everyone.
    const allowlist = new Set(parseWhatsAppAllowedRecipients(["+33 6 12 34 56 78"]));
    expect(
      isWhatsAppRecipientEligible({
        customer: FRENCH_USER,
        customerKind: "phone_number",
        allowedMarkets,
        allowedRecipients: allowlist,
      }),
    ).toBe(true);
    expect(
      isWhatsAppRecipientEligible({
        customer: BRAZIL_USER,
        customerKind: "phone_number",
        allowedMarkets,
        allowedRecipients: allowlist,
      }),
    ).toBe(false);
    expect(
      isWhatsAppRecipientEligible({
        customer: FRENCH_USER,
        customerKind: "phone_number",
        allowedMarkets,
        allowedRecipients: new Set<string>(),
      }),
    ).toBe(false);
    expect(() =>
      linqWhatsappDeploymentCodec.parse({
        provider: "linq-whatsapp",
        enabled: true,
        apiKey: "sk_live_test",
        signingSecret: SECRET_A,
        phoneNumber: SHARED_LINE,
        allowedMarkets: ["EEA"],
        baseUrl: "http://insecure.example.test/v1",
      }),
    ).toThrow(/https/);
    // Vatican City shares +39 06 698 with Italy and is outside the EEA.
    expect(inferPermittedWhatsAppMarket("+390669812345")).toBeNull();
    expect(inferPermittedWhatsAppMarket("+390612345678")).toBe("IT");
    expect(() =>
      linqWhatsappDeploymentCodec.parse({
        provider: "linq-whatsapp",
        enabled: true,
        apiKey: "sk_live_test",
        signingSecret: "whsec_not!base64",
        phoneNumber: SHARED_LINE,
        allowedMarkets: ["EEA"],
      }),
    ).toThrow(/base64/);
  });

  it("splits long plain-text replies verbatim at 4,096 characters without breaking emoji", () => {
    const body = `${"a".repeat(LINQ_WHATSAPP_TEXT_LIMIT - 1)}😀${"b".repeat(LINQ_WHATSAPP_TEXT_LIMIT)}`;
    const parts = splitOutboundBody(linqWhatsappOutbound, body);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(body);

    const literal = `[ref][1]\n\n${"x".repeat(LINQ_WHATSAPP_TEXT_LIMIT)}\n\n[1]: https://example.test`;
    const literalParts = splitOutboundBody(linqWhatsappOutbound, literal);
    expect(literalParts.length).toBeGreaterThan(1);
    expect(literalParts.some((part) => part.includes("[1]: https://example.test"))).toBe(true);
    expect(literalParts.some((part) => part.includes("[ref][1]"))).toBe(true);
    expect(
      parts.every(
        (part) => part.length <= LINQ_WHATSAPP_TEXT_LIMIT && !/[\uD800-\uDFFF]/u.test(part),
      ),
    ).toBe(true);
  });
});

describe("Linq WhatsApp webhook verification, rotation & intake", () => {
  it("verifies Standard Webhooks with secret rotation and rejects forged or stale requests", () => {
    const nowMs = Date.UTC(2026, 10, 5, 10, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);
    const body = JSON.stringify({
      id: "e1",
      type: "chat.read",
      timestamp: "2026-11-05T10:00:00Z",
      data: {},
    });

    const reqCurrent = signWhatsAppWebhook(body, { timestamp: nowSec, secrets: [SECRET_A_RAW] });
    const reqRotated = signWhatsAppWebhook(body, {
      timestamp: nowSec,
      secrets: [SECRET_B_RAW, SECRET_A_RAW],
    });
    const reqOldOnly = signWhatsAppWebhook(body, { timestamp: nowSec, secrets: [SECRET_B_RAW] });
    const reqStale = signWhatsAppWebhook(body, {
      timestamp: nowSec - 600,
      secrets: [SECRET_A_RAW],
    });
    const reqForged = signWhatsAppWebhook(body, {
      timestamp: nowSec,
      secrets: [Buffer.from("completely-wrong-secret-bytes-32")],
    });

    expect(verifyLinqWhatsAppWebhook(reqCurrent.headers, body, [SECRET_A], nowMs)).toBe(true);
    expect(verifyLinqWhatsAppWebhook(reqRotated.headers, body, [SECRET_A, SECRET_B], nowMs)).toBe(
      true,
    );
    expect(verifyLinqWhatsAppWebhook(reqOldOnly.headers, body, [SECRET_A, SECRET_B], nowMs)).toBe(
      true,
    );
    expect(verifyLinqWhatsAppWebhook(reqOldOnly.headers, body, [SECRET_A], nowMs)).toBe(false);
    expect(verifyLinqWhatsAppWebhook(reqStale.headers, body, [SECRET_A], nowMs)).toBe(false);
    expect(verifyLinqWhatsAppWebhook(reqForged.headers, body, [SECRET_A, SECRET_B], nowMs)).toBe(
      false,
    );
  });

  it("admits eligible phone_number senders, resolves missing customer fields via GET /chats/{chat}, and blocks ineligible senders", async () => {
    const fetchMock: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/chats/wchat-legacy")) {
        return Response.json({
          id: "wchat-legacy",
          customer: BRAZIL_USER,
          customer_kind: "phone_number",
          from: SHARED_LINE,
        });
      }
      if (url.endsWith("/chats/wchat-username")) {
        return Response.json({
          id: "wchat-username",
          customer: "US.13491208655302741918",
          customer_kind: "username_identifier",
          from: SHARED_LINE,
        });
      }
      if (url.endsWith("/chats/wchat-outage")) {
        return new Response("upstream unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    });

    const surface = buildWhatsAppSurface({
      allowedMarkets: ["FR", "BR"],
      previousSigningSecret: SECRET_B,
      fetch: fetchMock,
    });
    const events: MessagingInboundEvent[] = [];
    surface.onInbound(async (event) => {
      events.push(event);
    });

    // 1. Eligible FR user signed with previous secret during rotation -> admitted.
    const okRes = await surface.handleWebhook(
      "linq-whatsapp",
      signWhatsAppWebhook(JSON.stringify(inboundWhatsAppEvent({ id: "m-fr" })), {
        secrets: [SECRET_B_RAW],
      }),
    )!;
    expect(okRes.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "message",
      provider: "linq-whatsapp",
      threadId: "linq-whatsapp:wchat-1",
      handle: "m-fr",
      from: FRENCH_USER,
      content: "Bonjour Rakazo",
      isDirect: true,
      sentAt: new Date("2026-11-05T10:00:00.000Z"),
    });

    // 2. Older retained event omitting customer/customer_kind -> resolved via GET /v1/chats/{chat}.
    const legacyEvent = {
      id: "acc-evt-legacy",
      type: "message.received",
      timestamp: "2026-11-05T10:05:00.000Z",
      data: {
        message: {
          id: "m-br-legacy",
          chat_id: "wchat-legacy",
          direction: "inbound",
          from: SHARED_LINE,
          status: "received",
          created_at: "2026-11-05T10:05:00.000Z",
          parts: [{ type: "text", body: "Olá" }],
        },
      },
    };
    expect(
      (
        await surface.handleWebhook(
          "linq-whatsapp",
          signWhatsAppWebhook(JSON.stringify(legacyEvent)),
        )!
      ).status,
    ).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ from: BRAZIL_USER, handle: "m-br-legacy" });

    // 3. Eligible media-only inbound message arrives with empty content so direct intake reopens
    // the 24-hour window without starting a turn or downloading media.
    expect(
      (
        await surface.handleWebhook(
          "linq-whatsapp",
          signWhatsAppWebhook(
            JSON.stringify(
              inboundWhatsAppEvent({
                id: "m-sticker",
                parts: [{ type: "image", url: "https://example.test/x.png" }],
              }),
            ),
          ),
        )!
      ).status,
    ).toBe(200);
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ handle: "m-sticker", content: "", from: FRENCH_USER });

    // 4. Transient GET /chats/{chat} 503 returns HTTP 503 so Linq retries webhook delivery.
    const outageEvent = {
      id: "acc-evt-outage",
      type: "message.received",
      timestamp: "2026-11-05T10:05:30.000Z",
      data: {
        message: {
          id: "m-outage",
          chat_id: "wchat-outage",
          direction: "inbound",
          from: SHARED_LINE,
          status: "received",
          created_at: "2026-11-05T10:05:30.000Z",
          parts: [{ type: "text", body: "Retry me" }],
        },
      },
    };
    expect(
      (
        await surface.handleWebhook(
          "linq-whatsapp",
          signWhatsAppWebhook(JSON.stringify(outageEvent)),
        )!
      ).status,
    ).toBe(503);

    // 5. Blocked cases: US number, TR (outside narrowed allowedMarkets), username_identifier,
    // wrong sending line, unknown event types, and empty parts.
    const ignored = [
      inboundWhatsAppEvent({ id: "m-us", customer: US_USER, customerKind: "phone_number" }),
      inboundWhatsAppEvent({ id: "m-tr", customer: TURKEY_USER, customerKind: "phone_number" }),
      inboundWhatsAppEvent({
        id: "m-user",
        customer: "US.13491208655302741918",
        customerKind: "username_identifier",
      }),
      inboundWhatsAppEvent({ id: "m-wrong-line", from: "+33199999999" }),
      inboundWhatsAppEvent({ id: "m-empty-parts", parts: [] }),
      { id: "evt-win", type: "chat.window.opened", timestamp: "2026-11-05T10:06:00Z", data: {} },
      { id: "evt-tpl", type: "template.updated", timestamp: "2026-11-05T10:06:00Z", data: {} },
      { id: "evt-unk", type: "future.unknown.event", timestamp: "2026-11-05T10:06:00Z", data: {} },
    ];
    for (const payload of ignored) {
      const res = await surface.handleWebhook(
        "linq-whatsapp",
        signWhatsAppWebhook(JSON.stringify(payload)),
      )!;
      expect(res.status).toBe(200);
    }
    expect(events).toHaveLength(3);
  });

  it("cancels unread response bodies on 404 and 500 GET /chats/{chat} lookups", async () => {
    const notFoundRes = new Response("not found", { status: 404 });
    const serverErrRes = new Response("internal error", { status: 500 });
    const cancel404 = vi.spyOn(notFoundRes.body!, "cancel");
    const cancel500 = vi.spyOn(serverErrRes.body!, "cancel");

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/chats/wchat-missing")) return notFoundRes;
      if (url.endsWith("/chats/wchat-error")) return serverErrRes;
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const surface = buildWhatsAppSurface({ allowedMarkets: ["FR"], fetch: fetchMock });
    surface.onInbound(async () => {});

    const makeLookupEvent = (id: string, chatId: string) => ({
      id: `acc-evt-${id}`,
      type: "message.received",
      timestamp: "2026-11-05T10:05:00.000Z",
      data: {
        message: {
          id,
          chat_id: chatId,
          direction: "inbound",
          from: SHARED_LINE,
          status: "received",
          created_at: "2026-11-05T10:05:00.000Z",
          parts: [{ type: "text", body: "Hello" }],
        },
      },
    });

    const res404 = await surface.handleWebhook(
      "linq-whatsapp",
      signWhatsAppWebhook(JSON.stringify(makeLookupEvent("m-404", "wchat-missing"))),
    )!;
    expect(res404.status).toBe(200);
    expect(cancel404).toHaveBeenCalledTimes(1);

    const res500 = await surface.handleWebhook(
      "linq-whatsapp",
      signWhatsAppWebhook(JSON.stringify(makeLookupEvent("m-500", "wchat-error"))),
    )!;
    expect(res500.status).toBe(503);
    expect(cancel500).toHaveBeenCalledTimes(1);
  });

  it("parses signed WhatsApp delivery statuses and extracts structured failure.code only", async () => {
    expect(
      parseLinqWhatsAppStatuses(
        {
          id: "e-failed",
          type: "message.failed",
          timestamp: "2026-11-05T10:00:00Z",
          data: {
            message: {
              id: "wout-1",
              from: SHARED_LINE,
              status: "failed",
              failure: {
                code: "recipient_country_restricted",
                message: "Human text we must never branch on",
              },
            },
          },
        },
        SHARED_LINE,
      ),
    ).toEqual([
      {
        type: "status",
        provider: "linq-whatsapp",
        handle: "wout-1",
        status: "FAILED",
        errorCode: "recipient_country_restricted",
      },
    ]);

    expect(
      parseLinqWhatsAppStatuses(
        {
          id: "e-delivered",
          type: "message.delivered",
          timestamp: "2026-11-05T10:01:00Z",
          data: { message: { id: "wout-2", from: SHARED_LINE, status: "delivered" } },
        },
        SHARED_LINE,
      ),
    ).toEqual([
      {
        type: "status",
        provider: "linq-whatsapp",
        handle: "wout-2",
        status: "DELIVERED",
      },
    ]);

    // Wrong, missing, or malformed business line status fails closed.
    expect(
      parseLinqWhatsAppStatuses(
        {
          id: "e-other",
          type: "message.delivered",
          timestamp: "2026-11-05T10:01:00Z",
          data: { message: { id: "wout-3", from: "+33199999999", status: "delivered" } },
        },
        SHARED_LINE,
      ),
    ).toEqual([]);
    expect(
      parseLinqWhatsAppStatuses(
        {
          id: "e-malformed",
          type: "message.delivered",
          timestamp: "2026-11-05T10:01:00Z",
          data: { message: { id: "wout-4", from: "not-a-phone", status: "delivered" } },
        },
        SHARED_LINE,
      ),
    ).toEqual([]);
  });
});

describe("Linq WhatsApp outbound sends, 24-hour window & error classification", () => {
  it("sends exact Bearer token + Idempotency-Key, parses 202 acceptance, and classifies 2036/1xxx/2xxx/3xxx/429", async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const responses: Array<() => Response> = [
      // 202 AcceptedMessage
      () =>
        Response.json(
          {
            id: "wmsg-accepted-1",
            chat_id: "wchat-1",
            direction: "outbound",
            status: "accepted",
            created_at: "2026-11-05T10:01:00Z",
            parts: [{ type: "text", body: "Salut!" }],
          },
          { status: 202 },
        ),
      // 422 code 2036 outside_customer_window -> permanent
      () =>
        Response.json(
          {
            success: false,
            request_id: "req-2036",
            error: {
              status: 422,
              code: 2036,
              message: "Customer service window closed",
              context: { expires_at: "2026-11-04T10:00:00Z" },
            },
          },
          { status: 422 },
        ),
      // 429 rate limit with error.retry_after -> retryable with retryAfterMs
      () =>
        Response.json(
          {
            success: false,
            request_id: "req-429",
            error: { status: 429, code: 3001, message: "Rate limited", retry_after: 12 },
          },
          { status: 429, headers: { "retry-after": "12" } },
        ),
    ];

    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return responses.shift()!();
    };

    const surface = buildWhatsAppSurface({ fetch: fetchMock });
    const sent = await surface.sendToThread(
      { threadId: "linq-whatsapp:wchat-1", body: "Salut!", idempotencyKey: "outbox row 1" },
      context,
    );
    expect(sent).toEqual({ handle: "wmsg-accepted-1" });
    expect(requests[0]!.url).toBe("https://whatsapp.linq.example.test/v1/chats/wchat-1/messages");
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer sk_live_whatsapp_secret_token");
    expect(requests[0]!.headers.get("idempotency-key")).toBe(
      formatLinqWhatsAppIdempotencyKey("outbox row 1"),
    );
    expect(requests[0]!.body).toEqual({ parts: [{ type: "text", body: "Salut!" }] });

    // 422 / 2036 is permanent.
    await expect(
      surface.sendToThread(
        { threadId: "linq-whatsapp:wchat-1", body: "Late", idempotencyKey: "k-2036" },
        context,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MessagingSendError && err.permanent === true,
    );

    // 429 / 3001 is retryable and honors retry_after.
    await expect(
      surface.sendToThread(
        { threadId: "linq-whatsapp:wchat-1", body: "Busy", idempotencyKey: "k-429" },
        context,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MessagingSendError && err.permanent === false && err.retryAfterMs === 12_000,
    );

    expect(
      isPermanentLinqWhatsAppSendError(new LinqWhatsAppApiError("x", { status: 400, code: 1002 })),
    ).toBe(true);
    expect(
      isPermanentLinqWhatsAppSendError(new LinqWhatsAppApiError("x", { status: 422, code: 2036 })),
    ).toBe(true);
    expect(
      isPermanentLinqWhatsAppSendError(new LinqWhatsAppApiError("x", { status: 429, code: 2001 })),
    ).toBe(false);
    expect(
      isPermanentLinqWhatsAppSendError(new LinqWhatsAppApiError("x", { status: 503, code: 2001 })),
    ).toBe(false);
    expect(
      isPermanentLinqWhatsAppSendError(new LinqWhatsAppApiError("x", { status: 503, code: 3004 })),
    ).toBe(false);
    expect(
      isPermanentLinqWhatsAppSendError(new LinqWhatsAppApiError("x", { status: 422, code: 4004 })),
    ).toBe(true);
    expect(isPermanentLinqWhatsAppSendError(new Error("network reset"))).toBe(false);
  });

  it("enforces the 24-hour window and send-time allowlist without calling Linq when expired or revoked", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json(
        { id: "wmsg-ok", chat_id: "wchat-1", status: "accepted", parts: [] },
        { status: 202 },
      ),
    );
    const surface = buildWhatsAppSurface({
      allowedMarkets: ["FR"],
      allowedRecipients: [`+${FRENCH_USER}`],
      fetch: fetchMock,
    });

    type StoredRow = {
      id: string;
      idempotencyKey: string;
      kind: string;
      identityId: string | null;
      threadId: string | null;
      body: string;
      status: string;
      provider: string | null;
      providerHandle: string | null;
      deliveryStatus: string | null;
      deliveryTransport: string | null;
      deliveryErrorCode: string | null;
      deliveredAt: Date | null;
      sourceMessageId: string | null;
      attempts: number;
      nextAttemptAt: Date;
      claimedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    };

    let identityState = {
      id: "id-wa-1",
      provider: "linq-whatsapp",
      address: FRENCH_USER,
      dmThreadId: "linq-whatsapp:wchat-1",
      userId: "user-1",
      spaceId: "ws-1",
      outboundSinceInbound: 0,
      lastInboundAt: new Date(Date.now() - LINQ_WHATSAPP_WINDOW_MS - 60_000),
    };
    const rows = new Map<string, StoredRow>();

    const makeRow = (id: string, body: string): StoredRow => {
      const now = new Date();
      return {
        id,
        idempotencyKey: `reply:${id}`,
        kind: "dm",
        identityId: identityState.id,
        threadId: null,
        body,
        status: "pending",
        provider: "linq-whatsapp",
        providerHandle: null,
        deliveryStatus: null,
        deliveryTransport: null,
        deliveryErrorCode: null,
        deliveredAt: null,
        sourceMessageId: null,
        attempts: 0,
        nextAttemptAt: now,
        claimedAt: null,
        createdAt: now,
        updatedAt: now,
      };
    };

    const prisma = {
      messagingIdentity: {
        findUnique: async () => identityState,
        update: async ({ data }: { data: { outboundSinceInbound?: { increment: number } } }) => {
          if (data.outboundSinceInbound?.increment) {
            identityState.outboundSinceInbound += data.outboundSinceInbound.increment;
          }
          return identityState;
        },
      },
      space: { findUnique: async () => ({ id: "ws-1", pausedAt: null, deletedAt: null }) },
      user: { findUnique: async () => ({ id: "user-1", deactivatedAt: null }) },
      messagingDeliveryReceipt: { findUnique: async () => null },
      messagingOutbound: {
        findFirst: async ({
          where,
        }: {
          where?: {
            identityId?: string;
            status?: string | { in?: string[] };
            providerHandle?: string | null;
            OR?: Array<{ status?: { in?: string[] } }>;
          };
        }) =>
          [...rows.values()].find((r) => {
            if (where?.identityId && r.identityId !== where.identityId) return false;
            if (typeof where?.status === "string" && r.status !== where.status) return false;
            if (
              typeof where?.status === "object" &&
              where.status?.in &&
              !where.status.in.includes(r.status)
            ) {
              return false;
            }
            if (where && "providerHandle" in where && r.providerHandle !== where.providerHandle) {
              return false;
            }
            if (where?.OR?.some((branch) => branch.status?.in)) {
              const allowed = where.OR.flatMap((branch) => branch.status?.in ?? []);
              if (!allowed.includes(r.status)) return false;
            }
            return true;
          }) ?? null,
        findMany: async ({
          where,
        }: {
          where?: { identityId?: string; status?: { in?: string[] } };
        }) =>
          [...rows.values()].filter(
            (r) =>
              (!where?.identityId || r.identityId === where.identityId) &&
              (!where?.status?.in || where.status.in.includes(r.status)),
          ),
        updateMany: async ({
          where,
          data,
        }: {
          where: { id: string; status?: { in?: string[] } | string; claimedAt?: Date | null };
          data: Partial<StoredRow>;
        }) => {
          const row = rows.get(where.id);
          if (!row) return { count: 0 };
          if (typeof where.status === "string" && row.status !== where.status) return { count: 0 };
          if (
            typeof where.status === "object" &&
            where.status?.in &&
            !where.status.in.includes(row.status)
          ) {
            return { count: 0 };
          }
          if (
            where.claimedAt instanceof Date &&
            row.claimedAt?.getTime() !== where.claimedAt.getTime()
          ) {
            return { count: 0 };
          }
          Object.assign(row, { updatedAt: new Date() }, data);
          return { count: 1 };
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<StoredRow> }) => {
          const row = rows.get(where.id)!;
          Object.assign(row, { updatedAt: new Date() }, data);
          return row;
        },
      },
      $queryRaw: async () => [{ now: new Date(0) }],
      $executeRaw: async () => 1,
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    };

    const queue = new MessagingOutboundQueue({
      prisma: prisma as never,
      messaging: surface,
      jobs: {
        enqueue: vi.fn(async () => {}),
        enqueueIn: vi.fn(async () => {}),
        cancelIn: vi.fn(async () => {}),
        deleteByKey: vi.fn(async () => {}),
      } as never,
      artifacts: { get: vi.fn() } as never,
      events: { sendUserMessage: vi.fn(), notify: vi.fn() } as never,
    });

    // 1. Expired 24h window -> permanently failed WITHOUT calling Linq!
    rows.set("row-expired", makeRow("row-expired", "Too late"));
    await queue.send([{ identityId: identityState.id }]);
    expect(rows.get("row-expired")?.status).toBe("failed");
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Customer writes again -> window reopens -> send succeeds!
    identityState = { ...identityState, lastInboundAt: new Date(Date.now() - 60_000) };
    rows.set("row-open", makeRow("row-open", "Window open"));
    await queue.send([{ identityId: identityState.id }]);
    expect(rows.get("row-open")?.status).toBe("sent");
    expect(rows.get("row-open")?.deliveryStatus).toBe("accepted");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Recipient removed from allowlist (or ineligible address) -> blocked at send time without calling Linq!
    identityState = { ...identityState, address: "33699999999" };
    rows.set("row-revoked", makeRow("row-revoked", "Should be blocked"));
    await queue.send([{ identityId: identityState.id }]);
    expect(rows.get("row-revoked")?.status).toBe("failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Independent pause/resume of linq-whatsapp alongside linq texting on the same number", () => {
  it("pauses linq-whatsapp while leaving linq texting fully operational on the same line", async () => {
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
      load: async (ciphertext) => secretMap.get(ciphertext)!,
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

    const settings = new DeploymentMessagingSettings(
      prisma as never,
      secrets,
      deploymentMessagingCodecs,
    );

    const textingSummary = await settings.save(
      "linq",
      {
        provider: "linq",
        enabled: true,
        apiKey: "linq-v3-key",
        signingSecret: SECRET_A,
        phoneNumber: SHARED_LINE,
        baseUrl: "https://linq.example.test",
      },
      context,
      jobs as never,
    );
    const whatsappSummary = await settings.save(
      "linq-whatsapp",
      {
        provider: "linq-whatsapp",
        enabled: true,
        apiKey: "sk_live_wa_key",
        signingSecret: SECRET_A,
        phoneNumber: SHARED_LINE,
        allowedMarkets: ["EEA"],
        allowedRecipients: [`+${FRENCH_USER}`],
        baseUrl: "https://whatsapp.linq.example.test/v1",
      },
      context,
      jobs as never,
    );
    // Summaries never leak secrets or raw recipient phone numbers.
    expect(JSON.stringify(textingSummary)).not.toContain("linq-v3-key");
    expect(JSON.stringify(whatsappSummary)).not.toContain("sk_live_wa_key");
    expect(JSON.stringify(whatsappSummary)).not.toContain(FRENCH_USER);
    expect(whatsappSummary.details).toMatchObject({ allowedRecipientCount: 1 });

    const linqFetch: typeof globalThis.fetch = async () =>
      Response.json({ chat_id: "tchat-1", message: { id: "tsent-1", service: "SMS" } });
    const waFetch: typeof globalThis.fetch = async () =>
      Response.json(
        { id: "wsent-1", chat_id: "wchat-1", status: "accepted", parts: [] },
        { status: 202 },
      );

    const surface = new DeploymentMessagingSurface(settings, {
      linqTransport: { baseURL: "https://linq.example.test", fetch: linqFetch },
      linqWhatsappTransport: { baseURL: "https://whatsapp.linq.example.test/v1", fetch: waFetch },
    });
    const received: MessagingInboundEvent[] = [];
    surface.onInbound(async (event) => {
      received.push(event);
    });

    // Pause ONLY linq-whatsapp.
    await settings.setEnabled("linq-whatsapp", false, context, jobs as never);

    // WhatsApp webhook returns 404 and WhatsApp send is held (paused=true).
    const waReq = signWhatsAppWebhook(JSON.stringify(inboundWhatsAppEvent({ id: "m-paused" })));
    expect((await surface.handleWebhook("linq-whatsapp", waReq))?.status).toBe(404);
    await expect(
      surface.sendToThread(
        { threadId: "linq-whatsapp:wchat-1", body: "held", idempotencyKey: "wa-1" },
        context,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MessagingSendError && err.paused === true && err.permanent === false,
    );

    // Meanwhile, linq texting on the EXACT SAME phone number remains 100% operational!
    const textingBody = JSON.stringify({
      api_version: "v3",
      event_type: "message.received",
      data: {
        id: "tmsg-1",
        direction: "inbound",
        service: "SMS",
        sent_at: "2026-11-05T10:10:00Z",
        chat: {
          id: "tchat-1",
          is_group: false,
          owner_handle: { handle: SHARED_LINE, is_me: true },
        },
        sender_handle: { id: "u-1", handle: `+${FRENCH_USER}`, is_me: false },
        parts: [{ type: "text", value: "Still texting!" }],
      },
    });
    const textingReq = signWhatsAppWebhook(textingBody);
    expect((await surface.handleWebhook("linq", textingReq))?.status).toBe(200);
    expect(received).toEqual([
      expect.objectContaining({
        provider: "linq",
        from: `+${FRENCH_USER}`,
        content: "Still texting!",
      }),
    ]);
    expect(
      await surface.sendToThread(
        { threadId: "linq:tchat-1", body: "SMS still works", idempotencyKey: "tx-1" },
        context,
      ),
    ).toEqual({ handle: "tsent-1", transport: "SMS" });

    // Re-enable linq-whatsapp -> resumes immediately without restart.
    await settings.setEnabled("linq-whatsapp", true, context, jobs as never);
    const waReqResumed = signWhatsAppWebhook(
      JSON.stringify(inboundWhatsAppEvent({ id: "m-resumed" })),
    );
    expect((await surface.handleWebhook("linq-whatsapp", waReqResumed))?.status).toBe(200);
    expect(
      await surface.sendToThread(
        { threadId: "linq-whatsapp:wchat-1", body: "Back!", idempotencyKey: "wa-2" },
        context,
      ),
    ).toEqual({ handle: "wsent-1" });
  });
});
