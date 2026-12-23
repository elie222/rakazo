import { setTimeout as sleep } from "node:timers/promises";
import { isPrivateSurface, requestDeadline, withAbort } from "@rakazo/core";
import { z } from "zod";
import { OMITTED_ROWS } from "./host-screen.prompt.js";

const HOST_SCREEN_MAX_ACTIONS = 24;
export const LIVE_SCREEN_READ_MS = 1500;
export const LIVE_SCREEN_ACTION_MS = 3000;
export const FOREGROUND_APPROVAL_MS = 15_000;
/** Tree text the model reads per window; the driver walks at most this many elements. */
export const HOST_SCREEN_MAX_TREE_CHARS = 40_000;
export const HOST_SCREEN_MAX_ELEMENTS = 400;
/** Long screenshot edge. Larger images cost model tokens without making text easier to read. */
export const HOST_SCREEN_MAX_IMAGE_DIMENSION = 1_568;

const place = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[\p{L}\p{M}\p{N} .,'’&-]+$/u);
export const screenDestination = z.union([
  z.string().trim().min(1).max(120),
  z.strictObject({
    kind: z.literal("googleMaps"),
    route: z.strictObject({ origin: place, destination: place }).optional(),
  }),
]);
export type ScreenDestination = z.infer<typeof screenDestination>;

const app = z.string().trim().min(1).max(200);
const element = z.number().int().min(0).max(100_000);
const coordinate = z.number().finite().min(0).max(20_000);

const hostScreenAction = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("click"),
    element: element.optional(),
    x: coordinate.optional(),
    y: coordinate.optional(),
    button: z.enum(["left", "right"]).optional(),
    double: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("type"), text: z.string().max(10_000), element: element.optional() }),
  z.object({ kind: z.literal("set"), element, value: z.string().max(10_000) }),
  z.object({
    kind: z.literal("key"),
    key: z.string().min(1).max(32),
    modifiers: z
      .array(z.enum(["cmd", "shift", "option", "ctrl"]))
      .max(4)
      .optional(),
    element: element.optional(),
  }),
  z.object({
    kind: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right"]),
    amount: z.number().int().min(1).max(20).optional(),
    element: element.optional(),
    x: coordinate.optional(),
    y: coordinate.optional(),
  }),
  z.object({
    kind: z.literal("menu"),
    path: z.array(z.string().min(1).max(200)).min(1).max(8),
  }),
  z.object({ kind: z.literal("wait"), ms: z.number().int().min(0).max(5_000) }),
]);
// Live dictation is a separate wire action. Older desktops must reject it
// rather than silently treating a conditional fill as an unconditional set.
export const liveFill = z.strictObject({
  kind: z.literal("fill"),
  label: z.string().trim().min(1).max(160),
  value: z
    .string()
    .min(1)
    .max(500)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
});
export const hostWireActions = z
  .array(z.union([hostScreenAction, liveFill]))
  .min(1)
  .max(HOST_SCREEN_MAX_ACTIONS);
export type HostScreenAction = z.infer<typeof hostWireActions>[number];

// Keep the wire format readable so desktops can reply to older servers with an error.
export function screenTargetError(actions: readonly HostScreenAction[]): string | undefined {
  for (const [index, action] of actions.entries()) {
    if (action.kind !== "click" && action.kind !== "scroll") continue;
    if (action.element !== undefined || (action.x !== undefined && action.y !== undefined))
      continue;
    if (action.kind === "click") return `actions.${index}: click needs an element or both x and y.`;
    if (action.x !== undefined || action.y !== undefined)
      return `actions.${index}: scroll needs both x and y when targeting a point.`;
  }
}

export function windowsScreenActionError(actions: readonly HostScreenAction[]): string | undefined {
  for (const [index, action] of actions.entries()) {
    // The Windows driver passes these strings as process arguments.
    if (
      (action.kind === "key" && action.key.includes("\0")) ||
      (action.kind === "set" && action.value.includes("\0")) ||
      (action.kind === "menu" && action.path.some((label) => label.includes("\0")))
    )
      return `actions.${index}: On Windows, remove NUL characters from the action.`;
    switch (action.kind) {
      case "click":
        if (action.element === undefined)
          return `actions.${index}: On Windows, click an element number; clicking a point would move the user's pointer.`;
        if (action.double || action.button === "right")
          return `actions.${index}: On Windows, double and right clicks would move the user's pointer. Click the element, or use set or menu instead.`;
        break;
      case "type":
        return `actions.${index}: On Windows, type would take over the user's keyboard. Use set with the field's whole new text instead.`;
      case "key":
        if (action.element !== undefined)
          return `actions.${index}: On Windows, keys go to whichever element has focus. Leave out element, or use set or click instead.`;
        break;
      case "scroll":
        if (action.element === undefined && (action.x !== undefined || action.y !== undefined))
          return `actions.${index}: On Windows, scroll an element number; scrolling at a point would move the user's pointer.`;
        break;
    }
  }
}

export const hostScreenMethods = {
  screenObserve: {
    app,
    botName: z.string().max(256).optional(),
    liveGrant: z.string().min(1).max(64).optional(),
    query: z.string().trim().min(1).max(200).optional(),
  },
  screenAct: {
    app,
    botName: z.string().max(256).optional(),
    liveGrant: z.string().min(1).max(64).optional(),
    snapshot: z.string().min(1).max(512).optional(),
    actions: z.array(hostScreenAction).min(1).max(HOST_SCREEN_MAX_ACTIONS),
  },
};

/** One app window: what the model sees and the numbered elements it can act on. */
export interface HostScreenObservation {
  bundleId?: string;
  canWatch?: boolean;
  canPressKey?: boolean;
  /** When supplied, other actions may need local foreground consent. */
  backgroundPressElements?: number[];
  canFill?: boolean;
  guideWindow?: string;
  app: string;
  title?: string;
  /** Numbered accessibility rows; `[N]` is the element number actions take. */
  tree: string;
  /** Only a complete live view can establish that a control is unique. */
  treeComplete?: boolean;
  /** Live actions must address the same window and accessibility snapshot. */
  snapshot?: string;
  /** Window-local screenshot. Click and scroll coordinates are pixels of this image. */
  image?: { mimeType: "image/png" | "image/jpeg"; data: string; width: number; height: number };
}

export interface HostScreenActResult {
  completed: number;
  /** Why the next action did not complete. Actions after it were not attempted. */
  error?: string;
  observation?: HostScreenObservation;
}

export type HostScreenScope = {
  botId: string;
  botName?: string;
  runId?: string;
  signal: AbortSignal;
  live?: boolean;
  liveGrant?: string;
  pid?: number;
  fill?: (
    pid: number,
    window: number,
    label: string,
    value: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  /** Re-read the granted process identity locally, including after an action. */
  application?: (
    pid: number,
    signal: AbortSignal,
  ) => Promise<{ appId: string; name: string } | undefined>;
  snapshot?: string;
};

/**
 * Drives apps on the person's own computer without taking their pointer, keyboard focus, or
 * front window. One implementation per platform driver; the server never sees which.
 */
export interface HostScreen {
  liveSession?(
    grant: string,
    signal: AbortSignal,
    switchTo?: ScreenDestination,
    botName?: string,
  ): Promise<{ app: string; name: string; handsFree?: boolean } | undefined>;
  hasLiveGrant?(grant: string, app: string): boolean;
  watch?(scope: HostScreenScope, app: string): AsyncIterable<string>;
  observe(
    scope: HostScreenScope,
    app: string,
    options?: { query?: string },
  ): Promise<HostScreenObservation>;
  act(
    scope: HostScreenScope,
    app: string,
    actions: readonly HostScreenAction[],
  ): Promise<HostScreenActResult>;
  close(): Promise<void>;
}

/** A message written for the bot. It reveals nothing beyond the person's own screen. */
export class HostScreenError extends Error {
  constructor(message: string) {
    super(message.length > 500 ? `${message.slice(0, 500)}…` : message);
    this.name = "HostScreenError";
  }
}

export const EXPIRED_LIVE_GRANT_MESSAGE = "Select the app again to start live control.";
export const SENSITIVE_WINDOW_MESSAGE =
  "This window may contain a password or key. Hide it before starting live control.";
export const PRIVATE_WINDOW_MESSAGE = "Private window.";
export const STALE_WINDOW_MESSAGE = "The window changed.";

export function checkLiveWindow(appId: string, title?: string) {
  if (isPrivateSurface({ appId, title })) throw new HostScreenError(PRIVATE_WINDOW_MESSAGE);
}

export function screenSnapshot(windowId: string | number, snapshot?: string) {
  return snapshot ? JSON.stringify([windowId, snapshot]) : undefined;
}

export function checkScreenSnapshot(
  scope: HostScreenScope,
  windowId: string | number,
  snapshot?: string,
) {
  scope.signal.throwIfAborted();
  if (scope.snapshot && scope.snapshot !== screenSnapshot(windowId, snapshot))
    throw new HostScreenError(STALE_WINDOW_MESSAGE);
}

/** Caps the tree the model reads and says when rows were left out. */
export function boundedHostScreenTree(tree: string, truncated: boolean) {
  if (!truncated && !tree.endsWith("…") && tree.length <= HOST_SCREEN_MAX_TREE_CHARS)
    return { tree, treeComplete: true };
  const suffix = `\n${OMITTED_ROWS}`;
  return {
    tree: tree.slice(0, HOST_SCREEN_MAX_TREE_CHARS - suffix.length) + suffix,
    treeComplete: false,
  };
}

/**
 * Runs actions in order until one is refused, then looks at the window. Actions that ran stay
 * counted even when that look fails, so the bot never repeats them blindly.
 */
export async function actThenObserve(
  signal: AbortSignal,
  actions: readonly HostScreenAction[],
  perform: (action: HostScreenAction) => Promise<void>,
  observe: (signal: AbortSignal) => Promise<HostScreenObservation>,
  live = false,
): Promise<HostScreenActResult> {
  const started = performance.now();
  let completed = 0;
  let error: string | undefined;
  for (const action of actions) {
    try {
      signal.throwIfAborted();
      await perform(action);
    } catch (caught) {
      if (!(caught instanceof HostScreenError)) throw caught;
      error = caught.message;
      break;
    }
    completed += 1;
  }
  // A live session can request a fresh view while talking if the app is still drawing.
  if (!live) await sleep(300, undefined, { signal });
  signal.throwIfAborted();
  // A slow refresh must not obscure an action the driver already acknowledged.
  // Reserve half a second for transport within the bridge's action deadline.
  const remaining = LIVE_SCREEN_ACTION_MS - 500 - (performance.now() - started);
  const result = { completed, ...(error ? { error } : {}) };
  if (live && remaining <= 0) return result;
  const deadline = live
    ? requestDeadline(Math.min(remaining, LIVE_SCREEN_READ_MS), "Window refresh timed out.", signal)
    : undefined;
  try {
    const observation = deadline
      ? await withAbort(observe(deadline.signal), deadline.signal)
      : await observe(signal);
    return { ...result, observation };
  } catch (caught) {
    signal.throwIfAborted();
    if (deadline?.signal.aborted) return result;
    if (!(caught instanceof HostScreenError)) throw caught;
    return { completed, error: error ?? caught.message };
  } finally {
    deadline?.dispose();
  }
}
