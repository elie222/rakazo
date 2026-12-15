export function canRecordMeeting() {
  return Boolean(
    window.isSecureContext &&
      typeof BroadcastChannel !== "undefined" &&
      typeof indexedDB !== "undefined" &&
      typeof navigator.locks?.request === "function" &&
      typeof navigator.mediaDevices?.getUserMedia === "function",
  );
}
