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

export interface AvatarGaze {
  /** CSS transform of the body, in view box units. */
  head: string;
  /** CSS transform of the eyes, in view box units. */
  eyes: string;
}

const round = (value: number) => Math.round(value * 1000) / 1000;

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
  if (size <= 0) return null;
  const distance = Math.hypot(dx / (REACH.x * size), dy / (REACH.y * size));
  if (distance >= 1) return null;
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
  return {
    head: `translate(${round(frame.translateX * viewBoxWidth)}px, ${round(frame.translateY * viewBoxWidth)}px) scale(${round(frame.scaleX)}, ${round(frame.scaleY)})`,
    eyes: `translate(${round(frame.eyeX * unit)}px, ${round(frame.eyeY * unit)}px) scale(${round(Math.cos(yaw * radians))}, ${round(Math.cos(pitch * radians))})`,
  };
}

interface Gazer {
  viewBoxWidth: number;
  turned: boolean;
}

const gazers = new Map<SVGSVGElement, Gazer>();
let finePointer: MediaQueryList | undefined;
let reducedMotion: MediaQueryList | undefined;
let pointer: { x: number; y: number } | undefined;
let frame: number | undefined;

/**
 * Writes the turn on the avatar's `data-avatar-gaze` parts alone, so the browser restyles
 * two elements per avatar and not its whole drawing.
 */
function face(element: SVGSVGElement, gazer: Gazer, gaze: AvatarGaze | null) {
  if (!gaze && !gazer.turned) return;
  for (const part of element.querySelectorAll<SVGElement>("[data-avatar-gaze]")) {
    const transform = gaze?.[part.dataset.avatarGaze as keyof AvatarGaze] ?? "";
    if (part.style.transform !== transform) part.style.transform = transform;
  }
  gazer.turned = gaze !== null;
}

function faceFront() {
  pointer = undefined;
  for (const [element, gazer] of gazers) face(element, gazer, null);
}

function turn() {
  frame = undefined;
  const at = pointer;
  if (!at) return;
  // Every box is read before any style is written, so no read forces a style pass.
  const boxes = [...gazers].map(([element, gazer]) => ({
    element,
    gazer,
    box: element.getBoundingClientRect(),
  }));
  for (const { element, gazer, box } of boxes) {
    face(
      element,
      gazer,
      avatarGaze(
        at.x - (box.left + box.width / 2),
        at.y - (box.top + box.height / 2),
        box.width,
        gazer.viewBoxWidth,
      ),
    );
  }
}

function onPointerMove(event: PointerEvent) {
  if (event.pointerType === "touch" || !finePointer?.matches || reducedMotion?.matches) {
    if (pointer) faceFront();
    return;
  }
  pointer = { x: event.clientX, y: event.clientY };
  // Pointer events outrun the display; one pass per frame serves them all.
  frame ??= requestAnimationFrame(turn);
}

function watch(element: SVGSVGElement, viewBoxWidth: number) {
  if (gazers.size === 0) {
    finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", faceFront);
  }
  gazers.set(element, { viewBoxWidth, turned: false });
  return () => {
    const gazer = gazers.get(element);
    if (gazer) face(element, gazer, null);
    gazers.delete(element);
    if (gazers.size > 0) return;
    document.removeEventListener("pointermove", onPointerMove);
    document.documentElement.removeEventListener("pointerleave", faceFront);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    pointer = undefined;
    finePointer = undefined;
    reducedMotion = undefined;
  };
}

/**
 * Turns the avatar's head toward a nearby mouse or pen and back to the front when it leaves.
 * One pointer listener serves every avatar on the page and exists only while one is mounted;
 * a frame runs only after the pointer moved, and the browser eases each turn as a CSS
 * transition, so a page with a still pointer does no work. A new avatar waits for the next
 * pointer move, so mounting never animates. Disable it while the avatar plays its own motion:
 * it then eases back to the front.
 */
export function useAvatarGaze(
  ref: RefObject<SVGSVGElement | null>,
  enabled: boolean,
  viewBoxWidth: number,
) {
  useEffect(() => {
    if (enabled && ref.current) return watch(ref.current, viewBoxWidth);
  }, [enabled, ref, viewBoxWidth]);
}
