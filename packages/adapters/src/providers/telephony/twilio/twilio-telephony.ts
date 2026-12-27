import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  PhoneCallObservation,
  PhoneJoinReply,
  PhoneSpokenLine,
  PhoneStreamTarget,
  PlacePhoneCallRequest,
  TelephonyProvider,
} from "@rakazo/adapter-kit";
import { cancelResponseBody, deadlineSignal, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";
import {
  joinStep,
  observation,
  statusCallbackObservation,
  twilioMediaCodec,
} from "../../../phone-calls/twilio-wire-format.js";

const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const CALL_SID = /^CA[0-9a-f]{32}$/;
const NUMBER_SID = /^PN[0-9a-f]{32}$/;
/**
 * Keeps a call up until something redirects it: a stream that closes and a ring that is over must
 * not end it. Longer than any ring and any wait for a backup job.
 */
const PAUSE = '<Pause length="120"/>';
/** Twilio's settings to ask again after any failed answer. It leaves the fragment out of the signature. */
const RETRY = "#rc=5&rp=all";

const callResource = z.object({
  sid: z.string().regex(CALL_SID),
  status: z.string(),
  duration: z.string().nullish(),
});
const numberResource = z.object({ sid: z.string().regex(NUMBER_SID), phone_number: z.string() });
const availableNumbers = z.object({
  available_phone_numbers: z.array(z.object({ phone_number: z.string() })),
});
const errorBody = z.object({ code: z.number().int() });

const ENDED = new Set<PhoneCallObservation["status"]>([
  "completed",
  "busy",
  "no_answer",
  "failed",
  "canceled",
]);

export class TwilioTelephonyProvider implements TelephonyProvider {
  readonly media = twilioMediaCodec;

  constructor(
    private readonly config: {
      accountId: string;
      apiKey: string;
      apiSecret: string;
      webhookSecret: string;
      fetch?: typeof fetch;
    },
  ) {}

  describe() {
    return { id: "twilio", contractVersion: "1", adapterVersion: "1", capabilities: {} };
  }

  async buyNumber(input: { voiceUrl: string }, signal: AbortSignal) {
    const query = new URLSearchParams({ VoiceEnabled: "true", PageSize: "1" });
    const { available_phone_numbers: available } = await this.read(
      await this.call(`AvailablePhoneNumbers/US/Local.json?${query}`, signal),
      availableNumbers,
      signal,
    );
    const candidate = available[0];
    if (!candidate) throw new Error("Telephony provider has no numbers available");
    const bought = await this.read(
      await this.call("IncomingPhoneNumbers.json", signal, "POST", {
        PhoneNumber: candidate.phone_number,
        VoiceUrl: input.voiceUrl,
        VoiceMethod: "POST",
      }),
      numberResource,
      signal,
    );
    return { externalId: bought.sid, number: bought.phone_number };
  }

  async releaseNumber(externalId: string, signal: AbortSignal) {
    const response = await this.call(
      `IncomingPhoneNumbers/${sid(externalId, NUMBER_SID)}.json`,
      signal,
      "DELETE",
    );
    if (response.ok || response.status === 404) {
      cancelResponseBody(response);
      return;
    }
    await this.fail(response, signal);
  }

  async placeCall(request: PlacePhoneCallRequest, signal: AbortSignal) {
    const form = new URLSearchParams({
      To: request.to,
      From: request.from,
      Twiml: streamTwiml(request.stream),
      StatusCallback: request.statusUrl,
      StatusCallbackMethod: "POST",
      Timeout: String(request.ringSeconds),
      TimeLimit: String(request.timeLimitSeconds),
    });
    for (const event of ["initiated", "ringing", "answered", "completed"]) {
      form.append("StatusCallbackEvent", event);
    }
    const call = await this.read(
      await this.call("Calls.json", signal, "POST", form),
      callResource,
      signal,
    );
    return { externalId: call.sid };
  }

  async redirectCall(externalId: string, stream: PhoneStreamTarget, signal: AbortSignal) {
    await this.updateCall(externalId, streamTwiml(stream), signal);
  }

  async ringUser(
    externalId: string,
    request: { from: string; to: string; introduction: PhoneSpokenLine; stepUrl: string },
    signal: AbortSignal,
  ) {
    const url = escapeXml(request.stepUrl + RETRY);
    await this.updateCall(
      externalId,
      `<Response>${sayTwiml(request.introduction)}` +
        `<Dial answerOnBridge="true" callerId="${escapeXml(request.from)}" action="${url}">` +
        `<Number url="${url}">${escapeXml(request.to)}</Number></Dial></Response>`,
      signal,
    );
  }

  private async updateCall(externalId: string, twiml: string, signal: AbortSignal) {
    const response = await this.call(`Calls/${sid(externalId, CALL_SID)}.json`, signal, "POST", {
      Twiml: twiml,
    });
    if (!response.ok) await this.fail(response, signal);
    cancelResponseBody(response);
  }

  async hangUp(externalId: string, signal: AbortSignal) {
    const response = await this.call(`Calls/${sid(externalId, CALL_SID)}.json`, signal, "POST", {
      Status: "completed",
    });
    if (response.ok || response.status === 404) {
      cancelResponseBody(response);
      return;
    }
    // Twilio refuses to update a call that has already ended.
    if (response.status === 400) {
      cancelResponseBody(response);
      const call = await this.getCall(externalId, signal);
      if (!call || ENDED.has(call.status)) return;
      throw new Error("Telephony provider could not hang up the call (HTTP 400)");
    }
    await this.fail(response, signal);
  }

  async getCall(externalId: string, signal: AbortSignal) {
    const response = await this.call(`Calls/${sid(externalId, CALL_SID)}.json`, signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    const call = await this.read(response, callResource, signal);
    return observation(call.sid, call.status, call.duration) ?? null;
  }

  inboundResponse(message: string) {
    return twimlResponse(`<Response><Say>${escapeXml(message)}</Say><Hangup/></Response>`);
  }

  readJoinStep(url: string, body: string, headers: Headers) {
    const params = new URLSearchParams(body);
    if (!verifyTwilioSignature(this.config.webhookSecret, url, params, headers)) return "invalid";
    return joinStep(params);
  }

  joinResponse(reply: PhoneJoinReply) {
    // A document that ends without hanging up connects the two sides.
    if (reply === "join") return twimlResponse("<Response/>");
    if (reply === "hang_up") return twimlResponse("<Response><Hangup/></Response>");
    if (reply === "wait") return twimlResponse(`<Response>${PAUSE}</Response>`);
    if ("url" in reply) return twimlResponse(streamTwiml(reply));
    // Any key posts back to the same URL, even #, which by default only submits earlier digits.
    // Voicemail presses none and is hung up.
    return twimlResponse(
      `<Response><Gather numDigits="1" finishOnKey="" timeout="10">${sayTwiml(reply.ask).repeat(2)}</Gather><Hangup/></Response>`,
    );
  }

  verifyWebhook(url: string, body: string, headers: Headers) {
    const params = new URLSearchParams(body);
    if (!verifyTwilioSignature(this.config.webhookSecret, url, params, headers)) return "invalid";
    return statusCallbackObservation(params);
  }

  private call(
    path: string,
    signal: AbortSignal,
    method = "GET",
    form?: Record<string, string> | URLSearchParams,
  ) {
    const { accountId, apiKey, apiSecret } = this.config;
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountId)}/${path}`;
    return (this.config.fetch ?? fetch)(url, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString("base64")}`,
        Accept: "application/json",
        ...(form && { "Content-Type": "application/x-www-form-urlencoded" }),
      },
      signal: deadlineSignal(TIMEOUT_MS, signal),
      redirect: "error",
      ...(form && { body: new URLSearchParams(form).toString() }),
    });
  }

  private async read<T>(response: Response, schema: z.ZodType<T>, signal: AbortSignal) {
    if (!response.ok) return this.fail(response, signal);
    const parsed = schema.safeParse(
      await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES, signal),
    );
    if (!parsed.success) throw new Error("Telephony provider returned an unexpected response");
    return parsed.data;
  }

  /** Throws with the HTTP status and Twilio's numeric error code, never its message text. */
  private async fail(response: Response, signal: AbortSignal): Promise<never> {
    let code: number | undefined;
    try {
      const parsed = errorBody.safeParse(
        await readBoundedJsonResponse<unknown>(response, 16 * 1024, signal),
      );
      code = parsed.success ? parsed.data.code : undefined;
    } catch {
      // An unreadable error body still fails with the status below.
    }
    throw Object.assign(
      new Error(
        `Telephony provider returned HTTP ${response.status}${code ? ` (code ${code})` : ""}`,
      ),
      { status: response.status },
    );
  }
}

function sid(value: string, pattern: RegExp) {
  if (!pattern.test(value)) throw new Error("Invalid telephony provider resource ID");
  return value;
}

/**
 * Twilio signs the full callback URL followed by every form field, sorted by name, as
 * name + value, with HMAC-SHA1 keyed by the account's auth token.
 */
export function twilioSignature(secret: string, url: string, params: URLSearchParams) {
  const data = [...params]
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .reduce((acc, [key, value]) => acc + key + value, url);
  return createHmac("sha1", secret).update(data, "utf8").digest("base64");
}

function verifyTwilioSignature(
  secret: string,
  url: string,
  params: URLSearchParams,
  headers: Headers,
) {
  const signature = headers.get("x-twilio-signature");
  if (!signature) return false;
  const expected = Buffer.from(twilioSignature(secret, url, params));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function twimlResponse(twiml: string) {
  return { contentType: "text/xml", body: `<?xml version="1.0" encoding="UTF-8"?>${twiml}` };
}

function sayTwiml({ text, language }: PhoneSpokenLine) {
  return `<Say language="${escapeXml(language)}">${escapeXml(text)}</Say>`;
}

function streamTwiml({ url, parameters, say }: PhoneStreamTarget) {
  const target = new URL(url);
  if (target.protocol !== "wss:" || target.search || target.hash) {
    throw new Error("A phone media stream needs a wss URL without a query string");
  }
  const values = Object.entries(parameters)
    .map(([name, value]) => `<Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`)
    .join("");
  const stream = `<Connect><Stream url="${escapeXml(url)}">${values}</Stream></Connect>`;
  return `<Response>${say ? sayTwiml(say) : ""}${stream}${PAUSE}</Response>`;
}

function escapeXml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
