import { describe, expect, it } from "vitest";
import {
  MAX_MCP_EVENT_TIMESTAMP_SKEW_SECONDS,
  signMcpEventWebhook,
  verifyMcpEventWebhook,
} from "./mcp-event-webhook.js";

const secret = `whsec_${Buffer.from("super-secret-signing-key").toString("base64")}`;
const rawBody = JSON.stringify({ event: "ticket.assigned", data: { id: 42 } });
const nowSeconds = 1_800_000_000;

describe("verifyMcpEventWebhook", () => {
  it("accepts a valid signed delivery within the timestamp window", () => {
    const webhookId = "msg_123";
    const webhookTimestamp = String(nowSeconds - 60);
    const sig = signMcpEventWebhook({ rawBody, secret, webhookId, webhookTimestamp });
    expect(
      verifyMcpEventWebhook({
        rawBody,
        secret,
        webhookId,
        webhookTimestamp,
        webhookSignature: `v1,rotatedold ${sig}`,
        nowSeconds,
      }),
    ).toEqual({ ok: true, idempotencyKey: "msg_123" });
  });

  it("rejects missing headers, stale timestamps, invalid signatures, and tampered bodies", () => {
    const webhookId = "msg_123";
    const freshTs = String(nowSeconds);
    const validSig = signMcpEventWebhook({
      rawBody,
      secret,
      webhookId,
      webhookTimestamp: freshTs,
    });

    expect(
      verifyMcpEventWebhook({
        rawBody,
        secret,
        webhookId: "",
        webhookTimestamp: freshTs,
        webhookSignature: validSig,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: "missing_headers" });

    expect(
      verifyMcpEventWebhook({
        rawBody,
        secret,
        webhookId,
        webhookTimestamp: String(nowSeconds - MAX_MCP_EVENT_TIMESTAMP_SKEW_SECONDS - 1),
        webhookSignature: validSig,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: "timestamp_out_of_range" });

    expect(
      verifyMcpEventWebhook({
        rawBody,
        secret,
        webhookId,
        webhookTimestamp: "not-a-timestamp",
        webhookSignature: validSig,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: "invalid_timestamp" });

    expect(
      verifyMcpEventWebhook({
        rawBody: `${rawBody} `,
        secret,
        webhookId,
        webhookTimestamp: freshTs,
        webhookSignature: validSig,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
  });
});
