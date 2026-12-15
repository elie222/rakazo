import { ClientError } from "@rakazo/core";
import { getSnapshot, subscribe } from "./call-session";
import { dictation } from "./dictation";

let answering = 0;
let meeting: (() => void) | undefined;

export function beginMeetingCapture(interrupt: () => void, signal: AbortSignal) {
  if (voiceWorkInProgress())
    throw new ClientError("CONFLICT", "Microphone in use", "MICROPHONE_BUSY");
  meeting = interrupt;
  const unsubscribe = subscribe(() => {
    if (getSnapshot()) interrupt();
  });
  const stopListening = dictation.subscribe(({ status }) => {
    if (status !== "idle") interrupt();
  });
  signal.addEventListener(
    "abort",
    () => {
      unsubscribe();
      stopListening();
      if (meeting === interrupt) meeting = undefined;
    },
    { once: true },
  );
}

export function voiceWorkInProgress(): boolean {
  return (
    Boolean(meeting) || answering > 0 || getSnapshot() !== null || dictation.state.status !== "idle"
  );
}

// An answer can commit on the server before the local call session exists.
export function beginCallAnswer() {
  answering++;
  meeting?.();
  return () => {
    answering--;
  };
}
