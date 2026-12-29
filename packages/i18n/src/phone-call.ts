import { t } from "@lingui/core/macro";
import type { MessageBlock, PhoneCallLine } from "@rakazo/contracts";
import { transcriptTime } from "@rakazo/core";
import { timeLimitLine } from "./billing.js";

export type PhoneCallBlock = Extract<MessageBlock, { kind: "phone_call" }>;

/** True while the call can still be ended and the user can message the call agent. */
export function phoneCallLive(block: Pick<PhoneCallBlock, "status">): boolean {
  return block.status !== "ended";
}

/**
 * The card's status line. `seconds` is how long this client has seen the current live status;
 * the server sends no start time, so the clock starts when the card first sees it. `countdown` is
 * the seconds left before the call's time limit once it counts down.
 */
export function phoneCallStatusLine(
  block: Pick<PhoneCallBlock, "status" | "endReason" | "durationSeconds" | "availableSeconds">,
  seconds: number,
  countdown: number | null = null,
): string {
  const clock = transcriptTime(seconds * 1000);
  const limit = timeLimitLine(
    countdown,
    block.status === "dialing" ? block.availableSeconds : undefined,
  );
  const status = (() => {
    switch (block.status) {
      case "dialing":
        return t`Calling…`;
      case "connected":
        return t`In call · ${clock}`;
      case "on_hold":
        return t`On hold · ${clock}`;
      case "ended":
        return null;
    }
  })();
  if (status !== null) return limit ? `${status} · ${limit}` : status;
  switch (block.endReason) {
    case "no_answer":
      return t`No answer`;
    case "busy":
      return t`Line busy`;
    case "failed":
      return t`Call failed`;
    case "ended_by_user":
      return t`You ended the call`;
    case "time_limit":
      return t`Reached the time limit`;
    case "completed":
    case undefined: {
      const total = block.durationSeconds;
      if (total === undefined) return t`Call ended`;
      if (total < 60) return t`Call ended · ${total} sec`;
      const minutes = Math.round(total / 60);
      return t`Call ended · ${minutes} min`;
    }
  }
}

/** Who said a transcript line; notes are the call agent's own record and carry no speaker. */
export function phoneCallSpeaker(speaker: PhoneCallLine["speaker"], toLabel: string): string {
  switch (speaker) {
    case "agent":
      return t`Assistant`;
    case "party":
      return toLabel.trim() || t`Them`;
    case "user":
      return t`You`;
    case "note":
      return "";
  }
}
