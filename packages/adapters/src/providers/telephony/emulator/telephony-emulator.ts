import type {
  PhoneCallObservation,
  PhoneJoinReply,
  PhoneStreamTarget,
  PlacePhoneCallRequest,
  TelephonyProvider,
} from "@rakazo/adapter-kit";
import {
  joinStep,
  statusCallbackObservation,
  twilioMediaCodec,
} from "../../../phone-calls/twilio-wire-format.js";

interface EmulatedCall extends PlacePhoneCallRequest {
  externalId: string;
  status: PhoneCallObservation["status"];
  redirects: PhoneStreamTarget[];
  /** The numbers this call has rung to join it. */
  rang: { from: string; to: string }[];
}

/**
 * An in-memory phone network for local use and tests. Calls are answered at once; its media
 * socket speaks the Twilio format, and status callbacks are form bodies accepted unsigned.
 */
export class TelephonyEmulator implements TelephonyProvider {
  readonly media = twilioMediaCodec;
  readonly numbers = new Map<string, { number: string; voiceUrl: string }>();
  readonly calls = new Map<string, EmulatedCall>();
  private sequence = 0;

  describe() {
    return {
      id: "emulator",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { offline: true },
    };
  }

  async buyNumber({ voiceUrl }: { voiceUrl: string }) {
    const externalId = `PN-emulator-${++this.sequence}`;
    const number = `+1555${String(this.sequence).padStart(7, "0")}`;
    this.numbers.set(externalId, { number, voiceUrl });
    return { externalId, number };
  }

  async releaseNumber(externalId: string) {
    this.numbers.delete(externalId);
  }

  async placeCall(request: PlacePhoneCallRequest) {
    const externalId = `CA-emulator-${++this.sequence}`;
    this.calls.set(externalId, {
      ...request,
      externalId,
      status: "answered",
      redirects: [],
      rang: [],
    });
    return { externalId };
  }

  async redirectCall(externalId: string, stream: PhoneStreamTarget) {
    const call = this.calls.get(externalId);
    if (call?.status !== "answered") throw new Error("The call is not in progress");
    call.redirects.push(stream);
    call.stream = stream;
  }

  async ringUser(externalId: string, { from, to }: { from: string; to: string }) {
    const call = this.calls.get(externalId);
    if (call?.status !== "answered") throw new Error("The call is not in progress");
    call.rang.push({ from, to });
  }

  readJoinStep(_url: string, body: string) {
    return joinStep(new URLSearchParams(body));
  }

  joinResponse(reply: PhoneJoinReply) {
    return { contentType: "application/json", body: JSON.stringify(reply) };
  }

  async hangUp(externalId: string) {
    const call = this.calls.get(externalId);
    if (call?.status === "answered" || call?.status === "ringing") call.status = "completed";
  }

  async getCall(externalId: string) {
    const call = this.calls.get(externalId);
    return call ? { externalId, status: call.status } : null;
  }

  inboundResponse(message: string) {
    return { contentType: "text/plain", body: message };
  }

  verifyWebhook(_url: string, body: string) {
    return statusCallbackObservation(new URLSearchParams(body));
  }
}
