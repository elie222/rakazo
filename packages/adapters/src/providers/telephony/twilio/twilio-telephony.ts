import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  PhoneCallObservation,
  PhoneMediaCodec,
  PhoneMediaEvent,
  PhoneStreamTarget,
  PlacePhoneCallRequest,
  TelephonyProvider,
} from "@rakazo/adapter-kit";
import { cancelResponseBody, deadlineSignal, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";

const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const CALL_SID = /^CA[0-9a-f]{32}$/;
const NUMBER_SID = /^PN[0-9a-f]{32}$/;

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

const STATUSES: Record<string, PhoneCallObservation["status"]> = {
  queued: "ringing",
  initiated: "ringing",
  ringing: "ringing",
  "in-progress": "answered",
  completed: "completed",
  busy: "busy",
  "no-answer": "no_answer",
  failed: "failed",
  canceled: "canceled",
};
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
    const response = await this.call(`Calls/${sid(externalId, CALL_SID)}.json`, signal, "POST", {
      Twiml: streamTwiml(stream),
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
    return {
      contentType: "text/xml",
      body: `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(message)}</Say><Hangup/></Response>`,
    };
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
    throw new Error(
      `Telephony provider returned HTTP ${response.status}${code ? ` (code ${code})` : ""}`,
    );
  }
}

function sid(value: string, pattern: RegExp) {
  if (!pattern.test(value)) throw new Error("Invalid telephony provider resource ID");
  return value;
}

function observation(
  externalId: string | null,
  status: string | null,
  duration?: string | null,
): PhoneCallObservation | undefined {
  const mapped = status ? STATUSES[status] : undefined;
  if (!externalId || !mapped) return undefined;
  const seconds = duration ? Number(duration) : Number.NaN;
  return {
    externalId,
    status: mapped,
    ...(Number.isSafeInteger(seconds) && seconds >= 0 && { durationSeconds: seconds }),
  };
}

/** Reads Twilio's status callback form fields. Callers verify the signature first. */
export function statusCallbackObservation(params: URLSearchParams) {
  return (
    observation(params.get("CallSid"), params.get("CallStatus"), params.get("CallDuration")) ??
    ("ignored" as const)
  );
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

function streamTwiml({ url, parameters }: PhoneStreamTarget) {
  const target = new URL(url);
  if (target.protocol !== "wss:" || target.search || target.hash) {
    throw new Error("A phone media stream needs a wss URL without a query string");
  }
  const values = Object.entries(parameters)
    .map(([name, value]) => `<Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`)
    .join("");
  return `<Response><Connect><Stream url="${escapeXml(url)}">${values}</Stream></Connect></Response>`;
}

function escapeXml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

const streamMessage = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("start"),
    start: z.object({
      streamSid: z.string(),
      callSid: z.string(),
      customParameters: z.record(z.string(), z.string()).optional(),
    }),
  }),
  z.object({
    event: z.literal("media"),
    media: z.object({ payload: z.string(), track: z.string().optional() }),
  }),
  z.object({ event: z.literal("dtmf"), dtmf: z.object({ digit: z.string() }) }),
  z.object({ event: z.literal("stop") }),
]);

/** Twilio Media Streams messages. Shared with the emulator so tests drive the same socket. */
export const twilioMediaCodec: PhoneMediaCodec = {
  parse(message): PhoneMediaEvent | undefined {
    let json: unknown;
    try {
      json = JSON.parse(message);
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
    const parsed = streamMessage.safeParse(json);
    if (!parsed.success) return undefined;
    const value = parsed.data;
    switch (value.event) {
      case "start":
        return {
          type: "start",
          streamId: value.start.streamSid,
          callExternalId: value.start.callSid,
          parameters: value.start.customParameters ?? {},
        };
      case "media":
        return value.media.track === undefined || value.media.track === "inbound"
          ? { type: "audio", payload: value.media.payload }
          : undefined;
      case "dtmf":
        return { type: "keys", digits: value.dtmf.digit };
      case "stop":
        return { type: "stop" };
    }
  },
  audio: (streamSid, payload) => JSON.stringify({ event: "media", streamSid, media: { payload } }),
  clear: (streamSid) => JSON.stringify({ event: "clear", streamSid }),
  keys: (streamSid, digits) => JSON.stringify({ event: "dtmf", streamSid, dtmf: { digits } }),
};
