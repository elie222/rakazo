/**
 * x11vnc for a screen a person is typing into.
 *
 * Keypad keys arrive as XK_KP_n. With -xkb alone, x11vnc retypes them as End, Down and the other
 * navigation keys while the display's NumLock is off, whatever the viewer's own light shows.
 * -skip_lockkeys maps them onto plain digits and ignores the viewer's lock keys. A lock that an
 * older server left on turns KP_End into a digit, so clear it first.
 *
 * x11vnc drops pasted text for its first seconds, in case a login screen is still up. There is none
 * here, and X11VNC_AVOID_WINDOWS=never lets a person paste as soon as they take control.
 */
export function controlX11vncLines(
  layout: { display: string; displayNumber: string | number },
  socket: string,
): string[] {
  // Shorter polling and batching show a person's input sooner.
  return [
    `led=$(xset -display ${layout.display} q | sed -n 's/.*LED mask:[[:space:]]*//p' | head -n 1)`,
    `if [ "$((16#\${led:-0} & 2))" -ne 0 ]; then DISPLAY=${layout.display} xdotool key --clearmodifiers Num_Lock; fi`,
    `X11VNC_AVOID_WINDOWS=never nohup x11vnc -display ${layout.display} -forever -shared -nopw -rfbport 0 -unixsock ${socket} -xkb -skip_lockkeys -ncache 0 -wait 5 -defer 5 8>&- 9>&- </dev/null >/tmp/rakazo/x11vnc-control-${layout.displayNumber}.log 2>&1 &`,
  ];
}
