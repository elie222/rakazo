import { getSnapshot } from "./call-session";
import { dictation } from "./dictation";

let answering = 0;

export function voiceWorkInProgress(): boolean {
  return answering > 0 || getSnapshot() !== null || dictation.state.status !== "idle";
}

// An answer can commit on the server before the local call session exists.
export function beginCallAnswer() {
  answering++;
  return () => {
    answering--;
  };
}
