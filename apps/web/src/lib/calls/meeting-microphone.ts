import { ClientError, requestDeadline } from "@rakazo/core";

const name = "rakazo-meeting-microphone";

// Calls can coexist across tabs, but a meeting must have exclusive access.
export function claimMeetingMicrophone(signal: AbortSignal, interrupt: () => void) {
  signal.throwIfAborted();
  const channel = new BroadcastChannel(name);
  const closeChannel = () => {
    signal.removeEventListener("abort", closeChannel);
    channel.onmessage = null;
    channel.close();
  };
  channel.onmessage = interrupt;
  signal.addEventListener("abort", closeChannel, { once: true });
  return new Promise<void>((resolve, reject) => {
    navigator.locks
      .request(name, { ifAvailable: true }, (lock) => {
        signal.throwIfAborted();
        if (!lock) throw new ClientError("CONFLICT", "Microphone in use", "MICROPHONE_BUSY");
        resolve();
        return new Promise<void>((release) =>
          signal.addEventListener("abort", () => release(), { once: true }),
        );
      })
      .catch((error) => {
        closeChannel();
        reject(error);
      });
  });
}

export function claimVoiceMicrophone(signal: AbortSignal) {
  if (
    typeof window === "undefined" ||
    !navigator.locks?.request ||
    typeof BroadcastChannel === "undefined"
  )
    return;
  return new Promise<void>((resolve, reject) => {
    const channel = new BroadcastChannel(name);
    const deadline = requestDeadline(5000, "Microphone handoff timed out", signal);
    // Queue before interrupting the recorder so another recording cannot slip in.
    navigator.locks
      .request(name, { mode: "shared", signal: deadline.signal }, () => {
        deadline.dispose();
        signal.throwIfAborted();
        resolve();
        return new Promise<void>((release) =>
          signal.addEventListener("abort", () => release(), { once: true }),
        );
      })
      .catch((error) => {
        deadline.dispose();
        reject(error);
      });
    channel.postMessage("voice");
    channel.close();
  });
}
