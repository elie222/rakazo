/** A screen's rectangle in points, as Electron reports it. */
export type Bounds = { x: number; y: number; width: number; height: number };

/** The physical notch of a Mac display, in points. */
export type NotchSize = { width: number; height: number };

/** The kind of top edge the Notch hangs from: a physical notch, a plain screen edge, or the Windows taskbar side. */
export type NotchEdge =
  | { kind: "notch"; notch: NotchSize }
  | { kind: "plain" }
  | { kind: "windows" };

/**
 * The notch probe: one line of JavaScript for macOS's own `osascript`, printing JSON with every
 * screen's frame, top safe-area inset and the two areas either side of the notch.
 */
export const NOTCH_PROBE = [
  "-l",
  "JavaScript",
  "-e",
  'ObjC.import("AppKit"); var a=[], s=$.NSScreen.screens; for (var i=0;i<s.count;i++){var x=s.objectAtIndex(i), f=x.frame; a.push({x:f.origin.x,y:f.origin.y,w:f.size.width,h:f.size.height,top:x.safeAreaInsets.top,l:x.auxiliaryTopLeftArea.size.width,r:x.auxiliaryTopRightArea.size.width})} JSON.stringify(a)',
];

type ProbedScreen = {
  x: number;
  y: number;
  w: number;
  h: number;
  top: number;
  l: number;
  r: number;
};

/**
 * The notch of the display at these bounds, from the probe's output; null when it has none or the
 * output cannot be read. A notch is a top safe-area inset with an auxiliary area on both sides.
 * AppKit counts y up from the bottom of the first screen, Electron down from its top.
 */
export function notchFrom(output: string, bounds: Bounds): NotchSize | null {
  let screens: unknown;
  try {
    screens = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(screens)) return null;
  const probed = screens as (ProbedScreen | null)[];
  const first = probed[0]?.h ?? 0;
  const screen = probed.find(
    (each) =>
      each?.x === bounds.x &&
      first - each.y - each.h === bounds.y &&
      each.w === bounds.width &&
      each.h === bounds.height,
  );
  if (!screen || !(screen.top > 0) || !(screen.l > 0) || !(screen.r > 0)) return null;
  const width = screen.w - screen.l - screen.r;
  return width > 0 ? { width, height: screen.top } : null;
}

/** The edge on a display: Windows and Linux never read a notch; a Mac without one is plain. */
export function edgeFor(platform: NodeJS.Platform, output: string, bounds: Bounds): NotchEdge {
  if (platform === "win32") return { kind: "windows" };
  const notch = platform === "darwin" ? notchFrom(output, bounds) : null;
  return notch ? { kind: "notch", notch } : { kind: "plain" };
}

/** The display the Notch is on: the app window's while it is shown, else the last one, else the primary. */
export function pickDisplayId(
  appWindow: number | null,
  last: number | null,
  displays: number[],
  primary: number,
): number {
  if (appWindow !== null && displays.includes(appWindow)) return appWindow;
  if (last !== null && displays.includes(last)) return last;
  return primary;
}

/** The window's bounds: centered at the top of the display. */
export function topCenter(display: Bounds, size: { width: number; height: number }): Bounds {
  return {
    x: Math.round(display.x + (display.width - size.width) / 2),
    y: display.y,
    ...size,
  };
}
