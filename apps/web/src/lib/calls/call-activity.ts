import { getSnapshot } from "./call-session";

let answering = 0;

export function callInProgress(): boolean {
  return answering > 0 || getSnapshot() !== null;
}

// An answer can commit on the server before the local call session exists.
export function beginCallAnswer() {
  answering++;
  return () => {
    answering--;
  };
}
