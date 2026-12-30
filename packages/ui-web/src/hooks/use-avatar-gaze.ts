import type { AvatarPose } from "@rakazo/core";
import { AVATAR_MOTION_UNITS, AVATAR_REST_POSE, avatarFrame } from "@rakazo/core";
import type { RefObject } from "react";
import { useEffect, useLayoutEffect } from "react";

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

interface AvatarGaze {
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
  // View box units that make one step, for a move; a scale step moves an edge half a width.
  const move = (STEP_PX * viewBoxWidth) / size;
  const grow = (2 * STEP_PX) / size;
  const m = (value: number) => fixed(snap(value, move));
  // A scale grid counts from one, so an avatar at rest stays at exactly one at any size.
  const g = (value: number) => fixed(1 + snap(value - 1, grow));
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
let mounted = 0;
let pointer: { x: number; y: number } | undefined;
let framePending = false;
let allDirty = false;
const dirtyContainers = new Set<Element>();
/**
 * Parts whose turn was set without easing, with the passes left before their transition comes
 * back. A write between frames reaches its style pass only after the next frame's callbacks, so
 * the easing returns two passes later; one pass later the browser would still ease the turn.
 */
const snapped = new Map<SVGElement, number>();

function schedule() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(turn);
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
      snapped.set(part, 2);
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
    document.addEventListener("scroll", onPageMove, { capture: true, passive: true });
    window.addEventListener("resize", onPageMove, { passive: true });
  }
  pointer = at;
}

function release() {
  if (pointer) {
    document.removeEventListener("scroll", onPageMove, { capture: true });
    window.removeEventListener("resize", onPageMove);
  }
  pointer = undefined;
  allDirty = false;
  dirtyContainers.clear();
  // No pointer to pose under any more: the next turn of every avatar eases.
  for (const gazer of gazers.values()) gazer.fresh = false;
}

function turn() {
  framePending = false;
  for (const [part, passes] of snapped) {
    if (passes > 1) snapped.set(part, passes - 1);
    else {
      part.style.removeProperty("transition-property");
      snapped.delete(part);
    }
  }
  if (snapped.size > 0) schedule();
  const dirtyAll = allDirty;
  allDirty = false;
  const containers = dirtyContainers.size > 0 ? [...dirtyContainers] : null;
  dirtyContainers.clear();
  const at = pointer;
  if (!at) return;
  const targets: Gazer[] = [];
  if (dirtyAll) {
    for (const gazer of gazers.values()) targets.push(gazer);
  } else if (containers) {
    for (const gazer of gazers.values()) {
      if (gazer.fresh || containers.some((container) => container.contains(gazer.element))) {
        targets.push(gazer);
      }
    }
  } else {
    for (const gazer of gazers.values()) {
      if (gazer.fresh) targets.push(gazer);
    }
  }
  if (targets.length === 0) return;
  // Every box is read before any style is written, so no read forces a style pass.
  const boxes = targets.map((gazer) => ({
    gazer,
    box: gazer.element.getBoundingClientRect(),
  }));
  for (const { gazer, box } of boxes) {
    face(
      gazer,
      avatarGaze(
        at.x - (box.left + box.width / 2),
        at.y - (box.top + box.height / 2),
        box.width,
        gazer.viewBoxWidth,
      ),
      gazer.fresh,
    );
    gazer.fresh = false;
  }
}

function onPageMove(event?: Event) {
  if (gazers.size === 0) return;
  const target = event?.type === "scroll" ? event.target : null;
  if (
    target instanceof Element &&
    target !== document.documentElement &&
    target !== document.body
  ) {
    if (!allDirty) dirtyContainers.add(target);
  } else {
    allDirty = true;
    dirtyContainers.clear();
  }
  schedule();
}

function onPointerMove(event: PointerEvent) {
  // The event decides, not the device's primary pointer: a tablet's pen hovers like a mouse.
  if (event.pointerType === "touch") {
    if (pointer) faceFront();
    return;
  }
  hold({ x: event.clientX, y: event.clientY });
  // Pointer events outrun the display; one pass per frame serves them all.
  onPageMove();
}

/**
 * An embedded page takes the pointer's moves from this document without leaving its root
 * element, so no `pointerleave` fires: entering a frame is the pointer leaving this page.
 */
function onPointerOver(event: PointerEvent) {
  const target = event.target;
  if (
    pointer &&
    (target instanceof HTMLIFrameElement ||
      target instanceof HTMLObjectElement ||
      target instanceof HTMLEmbedElement)
  ) {
    faceFront();
  }
}

/**
 * The page's listeners live while any avatar is mounted, not only while one turns: an avatar
 * that stops working must find the pointer where it rests, and a lone one has no neighbour to
 * remember it. They are one counted set for the whole page, like the visibility hook beside
 * this one, and not a listener per avatar: a list of bots would otherwise handle every pointer
 * move once for each row.
 */
function track() {
  if (mounted++ === 0) {
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerover", onPointerOver, { passive: true });
    document.documentElement.addEventListener("pointerleave", faceFront);
    document.addEventListener("pointercancel", faceFront);
  }
  return () => {
    if (--mounted > 0) return;
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerover", onPointerOver);
    document.documentElement.removeEventListener("pointerleave", faceFront);
    document.removeEventListener("pointercancel", faceFront);
    // A pending frame finds no pointer and only hands back the easing of a snapped turn.
    release();
  };
}

function watch(element: SVGSVGElement, viewBoxWidth: number) {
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
  };
}

/**
 * Turns the avatar's head toward a nearby mouse or pen and back to the front when it leaves.
 * One pointer listener serves every avatar on the page and exists only while one is mounted;
 * a frame runs only after the pointer moved or the page scrolled or resized under it, and the
 * browser eases each turn as a CSS transition, so a page with a still pointer does no work.
 * An avatar that appears under a resting pointer takes its pose at once, so mounting never
 * animates. Turn it off under reduced motion, or while the avatar is out of view or plays its
 * own motion: it then snaps to the front, as the motion it hands over to fades in. `drawing`
 * names the parts that carry `data-avatar-gaze`; the avatar looks them up again when it changes.
 */
export function useAvatarGaze(
  ref: RefObject<SVGSVGElement | null>,
  enabled: boolean,
  viewBoxWidth: number,
  drawing: unknown = 0,
) {
  useEffect(track, []);
  // A layout effect: its cleanup runs in the commit that turns the avatar off, so the browser
  // never paints the working look inside a turned head. A passive cleanup may run a frame late.
  useLayoutEffect(() => {
    if (enabled && ref.current) return watch(ref.current, viewBoxWidth);
  }, [enabled, ref, viewBoxWidth, drawing]);
}
