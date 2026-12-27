import { z } from "zod";
import type { BackgroundJob, BackgroundJobPayloads } from "../background-jobs.js";

export const phoneCallJobSchemas = {
  /**
   * A placed phone call whose process stopped renewing its lease: point its audio at a live
   * process, or settle it when the call already ended. `unopened` counts the streams in a row
   * that no process took up.
   */
  "phone_call.recover": z.object({ callId: z.uuid(), unopened: z.number().int().optional() }),
  /** The user's phone rings or they are on the line, so no process holds the call's audio. */
  "phone_call.takeover": z.object({
    callId: z.uuid(),
    ring: z.string().min(1),
    externalId: z.string().min(1),
  }),
  /** Retry termination independently of the media lease, which postpones recovery. */
  "phone_call.hangup": z.object({ callId: z.uuid() }),
  /** Wake the thread once the media holder finishes writing the final transcript. */
  "phone_call.wake": z.object({ callId: z.uuid(), threadId: z.string().min(1) }),
};

export type PhoneCallJobPayloads = {
  [Name in keyof typeof phoneCallJobSchemas]: z.infer<(typeof phoneCallJobSchemas)[Name]>;
};

export function phoneCallRecoverJobKey(callId: string): string {
  return `phone_call.recover:${callId}`;
}

/** Recovers a phone call once its lease would have lapsed without renewal. */
export function phoneCallRecoverJob(
  callId: string,
  availableAt: Date,
  unopened = 0,
): BackgroundJob {
  return {
    name: "phone_call.recover",
    payload: { callId, unopened },
    availableAt,
    replaceKey: phoneCallRecoverJobKey(callId),
  };
}

/** Watches a takeover from the moment the user's phone rings until the AI is back or the call ends. */
export function phoneCallTakeoverJob(
  payload: BackgroundJobPayloads["phone_call.takeover"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "phone_call.takeover",
    payload,
    availableAt,
    replaceKey: `phone_call.takeover:${payload.callId}`,
  };
}

export function phoneCallHangupJobKey(callId: string): string {
  return `phone_call.hangup:${callId}`;
}

export function phoneCallHangupJob(callId: string, availableAt: Date): BackgroundJob {
  return {
    name: "phone_call.hangup",
    payload: { callId },
    availableAt,
    replaceKey: phoneCallHangupJobKey(callId),
  };
}

export function phoneCallWakeJobKey(callId: string): string {
  return `phone_call.wake:${callId}`;
}

export function phoneCallWakeJob(
  callId: string,
  threadId: string,
  availableAt: Date,
): BackgroundJob {
  return {
    name: "phone_call.wake",
    payload: { callId, threadId },
    availableAt,
    replaceKey: phoneCallWakeJobKey(callId),
  };
}
