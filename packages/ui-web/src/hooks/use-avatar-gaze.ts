import type { AvatarPose } from "@rakazo/core";
import { AVATAR_MOTION_UNITS, AVATAR_REST_POSE, avatarFrame } from "@rakazo/core";
import type { RefObject } from "react";
import { useEffect } from "react";

/**
 * The furthest turn and nod, in degrees: four fifths of the widest the authored working clips
 * make. A clip passes through its widest look; a pointer can hold a head there, and at the
 * clips' full angle the eyes of a narrow body rest against its edge.
 */
const MAX_YAW = 32;
const MAX_PITCH = 24;
/** The clips move a head about this far (in radius units) per degree it turns. */
const SHIFT_PER_DEGREE = 0.003;
/** How far in front of the page the pointer floats, in avatar widths: nearer turns sooner. */
const POINTER_DEPTH = 1.5;
/**
 * How far the pointer is noticed, in avatar widths. An avatar leads a row of text, so it
 * watches along its row and hands over to the next row's avatar above and below.
 */
const REACH = { x: 8, y: 1.25 };

/**
 * How many avatars watch the pointer at once. Heads in a crowd all swinging toward one cursor
 * read as noise, and every turning head costs the page a restyle on each frame the pointer moves.
 */
const WATCHERS = 2;

export interface AvatarGaze {
  /** CSS transform of the body, in view box units. */
  head: string;
  /** CSS transform of the eyes, in view box units. */
  eyes: string;
}

/**
 * The finest step of a turn, in rendered pixels: a quarter pixel moves no edge a viewer can see
 * on an unscaled display, and a pointer crawling across the face then writes a pose only when
 * it differs by one, not on every frame.
 */
const STEP_PX = 0.25;

/** `value` on a grid of `step`, symmetric around zero and never `-0`. */
const snap = (value: number, step: number) =>
  Math.round(Math.abs(value) / step) * Math.sign(value) * step + 0;
const fixed = (value: number) => Math.round(value * 1000) / 1000;

/**
 * The head turn of an avatar `size` pixels wide toward a pointer `dx`, `dy` pixels from its
 * centre, drawn in a view box `viewBoxWidth` wide; `null` when the pointer is out of reach.
 * The pose goes through the same flat projection the mobile clips use, and the eyes also
 * foreshorten by the angle they turned.
 */
export function avatarGaze(
  dx: number,
  dy: number,
  size: number,
  viewBoxWidth: number,
): AvatarGaze | null {
  const distance = reachDistance(dx, dy, size);
  return distance < 1 ? gazeAt(dx, dy, size, viewBoxWidth, distance) : null;
}

/** How far the pointer is in terms of the reach: 0 on the avatar, 1 at the edge of its reach. */
function reachDistance(dx: number, dy: number, size: number) {
  return size > 0
    ? Math.hypot(dx / (REACH.x * size), dy / (REACH.y * size))
    : Number.POSITIVE_INFINITY;
}

function gazeAt(dx: number, dy: number, size: number, viewBoxWidth: number, distance: number) {
  // Full attention over the near half of the reach, easing to none at its edge.
  const fade = Math.min(1, 2 * (1 - distance));
  const awake = fade * fade * (3 - 2 * fade);
  // The direction from the face to the pointer, as a unit vector's x and y.
  const length = Math.hypot(dx, dy, POINTER_DEPTH * size);
  const yaw = (dx / length) * MAX_YAW;
  const pitch = (dy / length) * MAX_PITCH;
  const pose: AvatarPose = {
    ...AVATAR_REST_POSE,
    yaw,
    pitch,
    x: yaw * SHIFT_PER_DEGREE,
    y: pitch * SHIFT_PER_DEGREE,
  };
  const frame = avatarFrame(pose, awake);
  const unit = viewBoxWidth / AVATAR_MOTION_UNITS;
  const radians = (awake * Math.PI) / 180;
  // View box units that make one step, for a move; a scale step moves an edge half a width.
  const move = (STEP_PX * viewBoxWidth) / size;
  const grow = (2 * STEP_PX) / size;
  const m = (value: number) => fixed(snap(value, move));
  const g = (value: number) => fixed(snap(value, grow));
  return {
    head: `translate(${m(frame.translateX * viewBoxWidth)}px, ${m(frame.translateY * viewBoxWidth)}px) scale(${g(frame.scaleX)}, ${g(frame.scaleY)})`,
    eyes: `translate(${m(frame.eyeX * unit)}px, ${m(frame.eyeY * unit)}px) scale(${g(Math.cos(yaw * radians))}, ${g(Math.cos(pitch * radians))})`,
  };
}

interface Gazer {
  element: SVGSVGElement;
  viewBoxWidth: number;
  /** The `data-avatar-gaze` parts, read once when the avatar registers. */
  parts: SVGElement[];
  turned: boolean;
  /** Registered under a resting pointer and not yet posed: it takes its pose without easing. */
  fresh: boolean;
}

const gazers = new Map<SVGSVGElement, Gazer>();
let finePointer: MediaQueryList | undefined;
let reducedMotion: MediaQueryList | undefined;
let pointer: { x: number; y: number } | undefined;
let frame: number | undefined;
/** Parts whose turn was set without easing; their transition comes back on the next frame. */
const snapped = new Set<SVGElement>();

function schedule() {
  frame ??= requestAnimationFrame(turn);
}

/**
 * Writes the turn on the avatar's `data-avatar-gaze` parts alone, so the browser restyles
 * two elements per avatar and not its whole drawing. An `instant` turn skips the easing of
 * the transform only: the same parts also fade between the idle and the working look, and
 * that fade has to run.
 */
function face(gazer: Gazer, gaze: AvatarGaze | null, instant = false) {
  if (!gaze && !gazer.turned) return;
  for (const part of gazer.parts) {
    const transform = gaze?.[part.dataset.avatarGaze as keyof AvatarGaze] ?? "";
    if (part.style.transform === transform) continue;
    if (instant) {
      part.style.transitionProperty = "opacity";
      snapped.add(part);
    }
    part.style.transform = transform;
  }
  gazer.turned = gaze !== null;
  if (snapped.size > 0) schedule();
}

function faceFront() {
  release();
  for (const gazer of gazers.values()) face(gazer, null);
}

/** The pointer rests where it last moved: a scroll or resize can put another avatar beside it. */
function hold(at: { x: number; y: number }) {
  if (!pointer) {
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule, { passive: true });
  }
  pointer = at;
}

function release() {
  if (pointer) {
    document.removeEventListener("scroll", schedule, { capture: true });
    window.removeEventListener("resize", schedule);
  }
  pointer = undefined;
  // No pointer to pose under any more: the next turn of every avatar eases.
  for (const gazer of gazers.values()) gazer.fresh = false;
}

function turn() {
  frame = undefined;
  for (const part of snapped) part.style.removeProperty("transition-property");
  snapped.clear();
  const at = pointer;
  if (!at) return;
  // Every box is read before any style is written, so no read forces a style pass.
  const boxes = [...gazers.values()].map((gazer) => ({
    gazer,
    box: gazer.element.getBoundingClientRect(),
  }));
  const near = boxes
    .map(({ gazer, box }) => {
      const dx = at.x - (box.left + box.width / 2);
      const dy = at.y - (box.top + box.height / 2);
      return { gazer, dx, dy, size: box.width, distance: reachDistance(dx, dy, box.width) };
    })
    .sort((a, b) => a.distance - b.distance);
  near.forEach(({ gazer, dx, dy, size, distance }, rank) => {
    const watching = rank < WATCHERS && distance < 1;
    face(gazer, watching ? gazeAt(dx, dy, size, gazer.viewBoxWidth, distance) : null, gazer.fresh);
    gazer.fresh = false;
  });
}

function onPointerMove(event: PointerEvent) {
  if (event.pointerType === "touch" || !finePointer?.matches || reducedMotion?.matches) {
    if (pointer) faceFront();
    return;
  }
  hold({ x: event.clientX, y: event.clientY });
  // Pointer events outrun the display; one pass per frame serves them all.
  schedule();
}

function watch(element: SVGSVGElement, viewBoxWidth: number) {
  if (gazers.size === 0) {
    finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", faceFront);
  }
  const parts = [...element.querySelectorAll<SVGElement>("[data-avatar-gaze]")];
  const gazer: Gazer = {
    element,
    viewBoxWidth,
    parts,
    turned: false,
    fresh: pointer !== undefined,
  };
  gazers.set(element, gazer);
  if (pointer) schedule();
  return () => {
    face(gazer, null, true);
    gazers.delete(element);
    if (gazers.size > 0) return;
    document.removeEventListener("pointermove", onPointerMove);
    document.documentElement.removeEventListener("pointerleave", faceFront);
    release();
    // A snap still waits for the frame that hands the easing back.
    if (frame !== undefined && snapped.size === 0) cancelAnimationFrame(frame);
    if (snapped.size === 0) frame = undefined;
    finePointer = undefined;
    reducedMotion = undefined;
  };
}

/**
 * Turns the avatar's head toward a nearby mouse or pen and back to the front when it leaves.
 * One pointer listener serves every avatar on the page and exists only while one is mounted;
 * a frame runs only after the pointer moved or the page scrolled or resized under it, and the
 * browser eases each turn as a CSS transition, so a page with a still pointer does no work.
 * An avatar that appears under a resting pointer takes its pose at once, so mounting never
 * animates. Turn it off while the avatar is out of view or plays its own motion: it then
 * snaps to the front, as the motion it hands over to fades in. `drawing` names the parts
 * that carry `data-avatar-gaze`; the avatar looks them up again when it changes.
 */
export function useAvatarGaze(
  ref: RefObject<SVGSVGElement | null>,
  enabled: boolean,
  viewBoxWidth: number,
  drawing: unknown = 0,
) {
  useEffect(() => {
    if (enabled && ref.current) return watch(ref.current, viewBoxWidth);
  }, [enabled, ref, viewBoxWidth, drawing]);
}
