import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { twilioMediaCodec } from "../../../phone-calls/twilio-wire-format.js";
import { TwilioTelephonyProvider, twilioSignature } from "./twilio-telephony.js";

const ACCOUNT = "AC00000000000000000000000000000000";
const CALL = `CA${"a".repeat(32)}`;
const NUMBER = `PN${"b".repeat(32)}`;
const BASE = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/`;
const signal = new AbortController().signal;

function provider(responses: Array<[number, unknown]>) {
  const requests: Array<{ url: string; method: string; form: URLSearchParams; auth: string }> = [];
  const twilio = new TwilioTelephonyProvider({
    accountId: ACCOUNT,
    apiKey: "SK00000000000000000000000000000000",
    apiSecret: "api-secret",
    webhookSecret: "auth-token",
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(url),
        method: init?.method ?? "GET",
        form: new URLSearchParams(String(init?.body ?? "")),
        auth: headers.get("authorization") ?? "",
      });
      const [status, body] = responses.shift() ?? [500, {}];
      return new Response(JSON.stringify(body), { status });
    },
  });
  return { twilio, requests };
}

const stream = {
  url: "wss://rakazo.example/api/phone-calls/media",
  parameters: { callId: "call-1", token: 'a&b"<c>' },
};

describe("TwilioTelephonyProvider", () => {
  it("buys the first available US number with the voice URL", async () => {
    const { twilio, requests } = provider([
      [200, { available_phone_numbers: [{ phone_number: "+15550001111" }] }],
      [201, { sid: NUMBER, phone_number: "+15550001111" }],
    ]);
    await expect(
      twilio.buyNumber({ voiceUrl: "https://rakazo.example/api/phone-calls/inbound" }, signal),
    ).resolves.toEqual({ externalId: NUMBER, number: "+15550001111" });
    expect(requests[0]?.url).toBe(
      `${BASE}AvailablePhoneNumbers/US/Local.json?VoiceEnabled=true&PageSize=1`,
    );
    expect(requests[0]?.auth).toBe(
      `Basic ${Buffer.from("SK00000000000000000000000000000000:api-secret").toString("base64")}`,
    );
    expect(requests[1]).toMatchObject({ url: `${BASE}IncomingPhoneNumbers.json`, method: "POST" });
    expect(Object.fromEntries(requests[1]!.form)).toEqual({
      PhoneNumber: "+15550001111",
      VoiceUrl: "https://rakazo.example/api/phone-calls/inbound",
      VoiceMethod: "POST",
    });
  });

  it("places a call that streams to the media socket", async () => {
    const { twilio, requests } = provider([[201, { sid: CALL, status: "queued" }]]);
    await expect(
      twilio.placeCall(
        {
          from: "+15550001111",
          to: "+15550002222",
          stream,
          statusUrl: "https://rakazo.example/api/phone-calls/events",
          timeLimitSeconds: 3600,
          ringSeconds: 45,
        },
        signal,
      ),
    ).resolves.toEqual({ externalId: CALL });
    const form = requests[0]!.form;
    expect(requests[0]).toMatchObject({ url: `${BASE}Calls.json`, method: "POST" });
    expect(form.get("To")).toBe("+15550002222");
    expect(form.get("From")).toBe("+15550001111");
    expect(form.get("Twiml")).toBe(
      '<Response><Connect><Stream url="wss://rakazo.example/api/phone-calls/media">' +
        '<Parameter name="callId" value="call-1"/>' +
        '<Parameter name="token" value="a&amp;b&quot;&lt;c&gt;"/>' +
        '</Stream></Connect><Pause length="120"/></Response>',
    );
    expect(form.getAll("StatusCallbackEvent")).toEqual([
      "initiated",
      "ringing",
      "answered",
      "completed",
    ]);
    expect(form.get("StatusCallbackMethod")).toBe("POST");
    expect(form.get("Timeout")).toBe("45");
    expect(form.get("TimeLimit")).toBe("3600");
  });

  it("refuses a stream URL with a query string", async () => {
    const { twilio, requests } = provider([]);
    await expect(
      twilio.redirectCall(CALL, { ...stream, url: `${stream.url}?token=x` }, signal),
    ).rejects.toThrow("query string");
    expect(requests).toHaveLength(0);
  });

  it("redirects and hangs up a live call", async () => {
    const { twilio, requests } = provider([
      [200, { sid: CALL, status: "in-progress" }],
      [200, { sid: CALL, status: "completed" }],
    ]);
    await twilio.redirectCall(CALL, stream, signal);
    await twilio.hangUp(CALL, signal);
    expect(requests.map((request) => [request.url, request.method])).toEqual([
      [`${BASE}Calls/${CALL}.json`, "POST"],
      [`${BASE}Calls/${CALL}.json`, "POST"],
    ]);
    expect(requests[0]!.form.get("Twiml")).toContain("<Connect><Stream");
    expect(Object.fromEntries(requests[1]!.form)).toEqual({ Status: "completed" });
  });

  it("rings the user into a live call and joins them only on a key press", async () => {
    const { twilio, requests } = provider([
      [200, { sid: CALL, status: "in-progress" }],
      [400, { code: 21220 }],
      [200, { sid: CALL, status: "in-progress" }],
    ]);
    const stepUrl = "https://rakazo.example/api/phone-calls/events/take-over?call=call-1";
    const spoken = (text: string) => ({ text, language: "es-MX" });
    const ring = {
      from: "+15550001111",
      to: "+15550002222",
      introduction: spoken("Hold & wait"),
      stepUrl,
    };
    await twilio.ringUser(CALL, ring, signal);
    await expect(twilio.ringUser(CALL, ring, signal)).rejects.toMatchObject({ status: 400 });
    expect(requests[0]).toMatchObject({ url: `${BASE}Calls/${CALL}.json`, method: "POST" });
    // One failed answer at the end of a ring would otherwise end the call.
    const retried = `${stepUrl}#rc=5&amp;rp=all`;
    expect(requests[0]!.form.get("Twiml")).toBe(
      '<Response><Say language="es-MX">Hold &amp; wait</Say>' +
        `<Dial answerOnBridge="true" callerId="+15550001111" action="${retried}">` +
        `<Number url="${retried}">+15550002222</Number></Dial></Response>`,
    );

    const read = (body: string, url = stepUrl) => {
      const signature = twilioSignature("auth-token", stepUrl, new URLSearchParams(body));
      return twilio.readJoinStep(url, body, new Headers({ "X-Twilio-Signature": signature }));
    };
    expect(read(`CallSid=${CALL}&CallStatus=in-progress`)).toBe("answered");
    expect(read(`CallSid=${CALL}&Digits=1`)).toBe("accepted");
    expect(read(`CallSid=${CALL}&Digits=2`)).toBe("answered");
    // Twilio reports a screened voicemail as completed too.
    expect(read(`CallSid=${CALL}&DialCallStatus=completed`)).toBe("finished");
    expect(read(`CallSid=${CALL}&DialCallStatus=failed`)).toBe("unreachable");
    expect(read("Digits=1", stepUrl.replace("call-1", "call-2"))).toBe("invalid");

    expect(twilio.joinResponse({ ask: spoken("Press 1") }).body).toMatch(
      /finishOnKey="".*<\/Gather><Hangup\/>/,
    );
    expect(twilio.joinResponse("join").body).not.toContain("Hangup");
    expect(twilio.joinResponse("hang_up").body).toContain("<Hangup/>");
    // The far end hears that the assistant is back before the stream resumes, and stays on the
    // line if a newer ring refuses that stream.
    const back = { ...stream, say: spoken("Back & ready") };
    await twilio.redirectCall(CALL, back, signal);
    expect(twilio.joinResponse(back).body).toContain(requests.at(-1)!.form.get("Twiml")!);
    expect(requests.at(-1)!.form.get("Twiml")).toMatch(
      /^<Response><Say language="es-MX">Back &amp; ready<\/Say><Connect><Stream .*<\/Connect><Pause length="120"\/><\/Response>$/,
    );
  });

  it("treats hanging up an ended call as done", async () => {
    const { twilio } = provider([
      [400, { code: 21220 }],
      [200, { sid: CALL, status: "completed", duration: "42" }],
    ]);
    await expect(twilio.hangUp(CALL, signal)).resolves.toBeUndefined();
  });

  it("maps call status and reports unknown calls as null", async () => {
    const { twilio } = provider([
      [200, { sid: CALL, status: "no-answer", duration: "0" }],
      [404, { code: 20404 }],
    ]);
    await expect(twilio.getCall(CALL, signal)).resolves.toEqual({
      externalId: CALL,
      status: "no_answer",
      durationSeconds: 0,
    });
    await expect(twilio.getCall(CALL, signal)).resolves.toBeNull();
  });

  it("verifies status callback signatures", () => {
    const { twilio } = provider([]);
    const url = "https://rakazo.example/api/phone-calls/events";
    const body = `CallSid=${CALL}&CallStatus=completed&CallDuration=42&AccountSid=${ACCOUNT}`;
    const signed = `${url}AccountSid${ACCOUNT}CallDuration42CallSid${CALL}CallStatuscompleted`;
    const signature = createHmac("sha1", "auth-token").update(signed).digest("base64");
    const headers = new Headers({ "X-Twilio-Signature": signature });

    expect(twilio.verifyWebhook(url, body, headers)).toEqual({
      externalId: CALL,
      status: "completed",
      durationSeconds: 42,
    });
    expect(twilio.verifyWebhook(`${url}?x=1`, body, headers)).toBe("invalid");
    expect(twilio.verifyWebhook(url, body.replace("42", "43"), headers)).toBe("invalid");
    expect(twilio.verifyWebhook(url, body, new Headers())).toBe("invalid");

    const unknown = `CallSid=${CALL}&CallStatus=paused`;
    const unknownSignature = createHmac("sha1", "auth-token")
      .update(`${url}CallSid${CALL}CallStatuspaused`)
      .digest("base64");
    expect(
      twilio.verifyWebhook(url, unknown, new Headers({ "X-Twilio-Signature": unknownSignature })),
    ).toBe("ignored");
  });

  it("answers inbound calls with escaped speech", () => {
    const { twilio } = provider([]);
    expect(twilio.inboundResponse("Calls & texts <off>").body).toContain(
      "<Say>Calls &amp; texts &lt;off&gt;</Say><Hangup/>",
    );
  });
});

describe("twilioMediaCodec", () => {
  it("parses media stream messages", () => {
    const parse = (value: unknown) => twilioMediaCodec.parse(JSON.stringify(value));
    expect(parse({ event: "connected", protocol: "Call", version: "1.0.0" })).toBeUndefined();
    expect(
      parse({
        event: "start",
        streamSid: "MZ1",
        start: { streamSid: "MZ1", callSid: CALL, customParameters: { callId: "call-1" } },
      }),
    ).toEqual({
      type: "start",
      streamId: "MZ1",
      callExternalId: CALL,
      parameters: { callId: "call-1" },
    });
    expect(parse({ event: "media", media: { track: "inbound", payload: "AAA=" } })).toEqual({
      type: "audio",
      payload: "AAA=",
    });
    expect(
      parse({ event: "media", media: { track: "outbound", payload: "AAA=" } }),
    ).toBeUndefined();
    expect(parse({ event: "dtmf", dtmf: { track: "inbound_track", digit: "5" } })).toEqual({
      type: "keys",
      digits: "5",
    });
    expect(parse({ event: "mark", mark: { name: "x" } })).toEqual({ type: "playback", id: "x" });
    expect(parse({ event: "stop", stop: { callSid: CALL } })).toEqual({ type: "stop" });
    expect(twilioMediaCodec.parse("not json")).toBeUndefined();
  });

  it("formats outbound messages", () => {
    expect(JSON.parse(twilioMediaCodec.audio("MZ1", "AAA="))).toEqual({
      event: "media",
      streamSid: "MZ1",
      media: { payload: "AAA=" },
    });
    expect(JSON.parse(twilioMediaCodec.mark("MZ1", "x"))).toEqual({
      event: "mark",
      streamSid: "MZ1",
      mark: { name: "x" },
    });
    expect(JSON.parse(twilioMediaCodec.clear("MZ1"))).toEqual({ event: "clear", streamSid: "MZ1" });
    expect(JSON.parse(twilioMediaCodec.keys("MZ1", "1#"))).toEqual({
      event: "dtmf",
      streamSid: "MZ1",
      dtmf: { digits: "1#" },
    });
  });
});
