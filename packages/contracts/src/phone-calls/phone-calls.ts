import { oc } from "@orpc/contract";
import { z } from "zod";

/**
 * A phone call a bot places to a business for its user. Dialing until someone or something
 * answers, connected while the call agent talks or works a phone menu, on hold while it waits for
 * a person, ended once the line closes.
 */
export const PhoneCallStatus = z.enum(["dialing", "connected", "on_hold", "ended"]);
export type PhoneCallStatus = z.infer<typeof PhoneCallStatus>;

export const PhoneCallEndReason = z.enum([
  /** The call agent finished and hung up, or the other side did after it connected. */
  "completed",
  "no_answer",
  "busy",
  "failed",
  /** The user ended it from the card. */
  "ended_by_user",
  /** It reached the deployment's longest call. */
  "time_limit",
]);
export type PhoneCallEndReason = z.infer<typeof PhoneCallEndReason>;

/** A fact the user approved the call agent to say, such as a name or an order number. */
export const PhoneCallFact = z.object({
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(200),
});
export type PhoneCallFact = z.infer<typeof PhoneCallFact>;

/**
 * One line of a call's transcript. `party` is whoever the call reached, so their words are
 * outside text; `user` is an instruction the owner sent during the call; `note` is the call
 * agent's own record of an action such as pressing keys.
 */
export const PhoneCallLine = z.object({
  speaker: z.enum(["agent", "party", "user", "note"]),
  text: z.string(),
  /** Milliseconds since the call connected, or since it was placed before it connected. */
  atMs: z.number().int().nonnegative(),
});
export type PhoneCallLine = z.infer<typeof PhoneCallLine>;

export const PhoneCallTranscript = z.object({
  callId: z.uuid(),
  status: PhoneCallStatus,
  lines: z.array(PhoneCallLine),
});
export type PhoneCallTranscript = z.infer<typeof PhoneCallTranscript>;

/** The most transcript lines a call keeps; later lines are dropped. */
export const PHONE_CALL_MAX_LINES = 600;

const call = z.object({ callId: z.uuid() });

export const PHONE_CALL_SAY_MAX_CHARS = 1000;

export const PHONE_NUMBER_MAX_CHARS = 40;

/** How often one call may ring the user's own phone; each ring is a second paid call. */
export const PHONE_CALL_MAX_RINGS = 3;

export const phoneCallsRpc = {
  phoneCalls: {
    /** The call's transcript so far; re-read when the card's `lines` count changes. */
    transcript: oc.input(call).output(PhoneCallTranscript),
    /** Hangs up a call that has not ended yet. */
    end: oc.input(call).output(z.void()),
    /** Tells the AI on a live call something, such as an answer to its question. */
    say: oc
      .input(call.extend({ text: z.string().trim().min(1).max(PHONE_CALL_SAY_MAX_CHARS) }))
      .output(z.void()),
    /** Rings the user's own phone to join a live call in place of the AI. */
    takeOver: oc
      .input(call.extend({ phone: z.string().trim().min(1).max(PHONE_NUMBER_MAX_CHARS) }))
      .output(z.void()),
    /** Stops ringing the user's phone and brings the AI back to the call. */
    stopRinging: oc.input(call).output(z.void()),
  },
};
