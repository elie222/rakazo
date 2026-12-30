import type { BackgroundJob } from "../background-jobs.js";

export function phoneCallRecoverJobKey(callId: string): string {
  return `phone_call.recover:${callId}`;
}

/** Recovers a phone call once its lease would have lapsed without renewal. */
export function phoneCallRecoverJob(callId: string, availableAt: Date): BackgroundJob {
  return {
    name: "phone_call.recover",
    payload: { callId },
    availableAt,
    replaceKey: phoneCallRecoverJobKey(callId),
  };
}

/** Renews a call's credit hold at `availableAt`, or ends the call when it cannot. */
export function phoneCallHoldJob(callId: string, availableAt: Date): BackgroundJob {
  return {
    name: "phone_call.recover",
    payload: { callId, hold: true },
    availableAt,
    replaceKey: `phone_call.hold:${callId}`,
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
