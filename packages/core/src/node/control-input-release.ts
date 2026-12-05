/**
 * A control connection can end with a mouse button or modifier still down in X. x11vnc releases
 * neither when its client vanishes nor when it is killed, and a later client's "no buttons"
 * pointer event does not clear a button either. Only a direct release does.
 */
const HELD_INPUT = [
  "mouseup 1",
  "mouseup 2",
  "mouseup 3",
  "keyup Control_L",
  "keyup Control_R",
  "keyup Shift_L",
  "keyup Shift_R",
  "keyup Alt_L",
  "keyup Alt_R",
  "keyup Super_L",
  "keyup Super_R",
  // AltGr arrives as ISO_Level3_Shift, which is a key of its own, and a Meta key as Meta.
  "keyup ISO_Level3_Shift",
  "keyup Meta_L",
  "keyup Meta_R",
].join(" ");

/**
 * Best effort and time-limited: a release must never fail or hang the command around it.
 *
 * x11vnc also runs this from its `-gone` hook, whenever a control client leaves. It cannot say
 * which client pressed what, and a phone that reconnects joins before its dead socket closes, so
 * waiting for the last client can leave a button or Ctrl down for the new session.
 *
 * Control is one person's lease, so other control connections are that person's own tab or
 * reconnect, and a join or leave may end their other drag. A dropped drag beats a stuck Ctrl.
 */
export function releaseHeldInputCommand(display: string) {
  return `DISPLAY=${display} timeout 2 xdotool ${HELD_INPUT} >/dev/null 2>&1 || true`;
}

/**
 * For x11vnc's `-afteraccept` hook, which can run after a new client's first input and would wipe
 * it. x11vnc 0.9.16 counts the new client in RFB_CLIENT_COUNT, so only 2 or more is an overlap
 * with a connection that may have left something held. An unset or malformed count does nothing.
 */
export function releaseHeldInputOnOverlapCommand(display: string) {
  return `case "\${RFB_CLIENT_COUNT:-}" in ""|*[!0-9]*|0*|1) ;; *) ${releaseHeldInputCommand(display)} ;; esac`;
}
