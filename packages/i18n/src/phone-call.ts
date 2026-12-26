import { t } from "@lingui/core/macro";
import type { MessageBlock, PhoneCallLine } from "@rakazo/contracts";
import { PHONE_CALL_MAX_RINGS } from "@rakazo/contracts";
import { transcriptTime } from "@rakazo/core";

export type PhoneCallBlock = Extract<MessageBlock, { kind: "phone_call" }>;

/** True while the call can still be ended and the user can message the call agent. */
export function phoneCallLive(block: Pick<PhoneCallBlock, "status">): boolean {
  return block.status !== "ended";
}

/** True while the user's phone rings or they are on the line, so nobody can message the AI. */
export function phoneCallTakenOver(block: Pick<PhoneCallBlock, "status" | "takeover">): boolean {
  return phoneCallLive(block) && (block.takeover === "ringing" || block.takeover === "joined");
}

/** The user can take over once the other side has answered, until their phone rang too often. */
export function phoneCallCanTakeOver(
  block: Pick<PhoneCallBlock, "status" | "takeover" | "takeoverRings">,
): boolean {
  return (
    phoneCallLive(block) &&
    block.status !== "dialing" &&
    !phoneCallTakenOver(block) &&
    (block.takeoverRings ?? 0) < PHONE_CALL_MAX_RINGS
  );
}

/** What the card says once the user did not join or could not be reached. */
export function phoneCallMissedLine(block: PhoneCallBlock): string | undefined {
  const { takeover } = block;
  if (!phoneCallLive(block)) return undefined;
  if (takeover === "stopped")
    return phoneCallCanTakeOver(block)
      ? t`You stopped the ring, so the AI is still on the call.`
      : t`You stopped the ring. Your phone was already called three times, so the AI stays on the call.`;
  if (takeover !== "missed" && takeover !== "unreachable") return undefined;
  if (!phoneCallCanTakeOver(block))
    return takeover === "missed"
      ? t`You did not join. Your phone was already called three times, so the AI stays on the call.`
      : t`Your phone could not be reached. It was already called three times, so the AI stays on the call.`;
  return takeover === "missed"
    ? t`You did not join, so the AI is still on the call.`
    : t`Your phone could not be reached, so the AI is still on the call.`;
}

export function phoneCallView(block: PhoneCallBlock, viewer: string | null, seconds: number) {
  const owner = block.ownerUserId === undefined || block.ownerUserId === viewer;
  const controls = owner && phoneCallLive(block);
  return {
    controls,
    transcript: owner && block.lines > 0,
    canTakeOver: owner && phoneCallCanTakeOver(block),
    question: controls && !phoneCallTakenOver(block) ? block.question?.trim() : undefined,
    missed: owner ? phoneCallMissedLine(block) : undefined,
    status: phoneCallStatusLine(block, seconds, owner),
  };
}

/**
 * The card's status line. `seconds` is how long this client has seen the current live status;
 * the server sends no start time, so the clock starts when the card first sees it.
 */
export function phoneCallStatusLine(
  block: Pick<PhoneCallBlock, "status" | "endReason" | "durationSeconds" | "takeover">,
  seconds: number,
  owner = true,
): string {
  const clock = transcriptTime(seconds * 1000);
  if (!owner && phoneCallTakenOver(block))
    return block.takeover === "ringing" ? t`Connecting the caller…` : t`In call · ${clock}`;
  if (phoneCallTakenOver(block))
    return block.takeover === "ringing"
      ? t`Ringing your phone…`
      : t`You are on the call · ${clock}`;
  switch (block.status) {
    case "dialing":
      return t`Calling…`;
    case "connected":
      return t`In call · ${clock}`;
    case "on_hold":
      return t`On hold · ${clock}`;
    case "ended":
      break;
  }
  switch (block.endReason) {
    case "no_answer":
      return t`No answer`;
    case "busy":
      return t`Line busy`;
    case "failed":
      return t`Call failed`;
    case "ended_by_user":
      return owner ? t`You ended the call` : t`Call ended`;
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
