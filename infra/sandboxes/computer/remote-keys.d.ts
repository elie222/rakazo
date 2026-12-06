export type RemoteKeyDefinition = { keysym: number; code: string };

export const REMOTE_KEYS: Readonly<Record<string, RemoteKeyDefinition>>;

export const REMOTE_MODIFIERS: readonly string[];

export type RemoteComputerSystem = "linux" | "windows" | "mac";

export type RemoteShortcutDefinition = RemoteKeyDefinition & {
  modifiers: readonly string[];
  /** Held modifiers this shortcut leaves out. */
  ignores?: readonly string[];
  /** The computers it works on. Without it, it works on all. */
  systems?: readonly RemoteComputerSystem[];
};

/** Shortcuts the PC keeps for itself, each sent by one tap with its own modifiers. */
export const REMOTE_SHORTCUTS: Readonly<Record<string, RemoteShortcutDefinition>>;

/** The shortcuts that work on a computer of this system, in the panel's order. */
export function shortcutsFor(system: RemoteComputerSystem): string[];

export function isRepeatingKey(name: string): boolean;

/**
 * The keysym a key types with Shift on the image's keymap, or the same one if Shift keeps it.
 * `lookup` is noVNC's, which reads back the old X keysyms of letters beyond Latin-1.
 */
export function shiftedKeysym(keysym: number, lookup?: (codePoint: number) => number): number;

/** True while a hardware key with this keysym is down on noVNC's own keyboard on its canvas. */
export function heldOnCanvas(rfb: unknown, keysym: number): boolean;

export type RemotePointerGesture = {
  /** Runs one step with the captured modifiers held. `shift` adds Shift for that step. */
  run(fn: () => void, hold?: { shift?: boolean }): void;
  /** Ends the gesture. */
  end(): void;
};

export type RemoteKeys = {
  /**
   * Sends a named key or shortcut with the person's modifiers. Modifier names are ignored here.
   */
  tap(name: string, options?: { control?: boolean }): void;
  /**
   * Sends the key now and, for arrows, Backspace and Delete, repeats it until `stopRepeat`. With
   * `delay` the first send waits that long, then calls `onStart`. `stopRepeat` cancels a waiting
   * press and calls its `onCancel`. Returns a function that quietly ends this press alone.
   */
  startRepeat(
    name: string,
    options?: { delay?: number; onStart?: () => void; onCancel?: () => void },
  ): () => void;
  /** Ends the running repeat and any press still waiting to start. */
  stopRepeat(): void;
  /** Holds a modifier that is off, and lets go of one that is held. */
  toggleModifier(name: string): void;
  modifierHeld(name: string): boolean;
  /**
   * Sends one key with the person's held modifiers. `latched: false` leaves them out, and
   * `control` adds Control for this key either way.
   */
  applyToTap(
    keysym: number | null | undefined,
    code?: string,
    options?: { control?: boolean; latched?: boolean },
  ): void;
  /**
   * Runs one complete pointer action with the person's modifiers held. With `shift`, Shift is
   * also down during `fn`, and a held Shift stays held.
   */
  withPointerModifiers(fn: () => void, hold?: { shift?: boolean }): void;
  /**
   * Holds the person's modifiers for a drag. The returned function lifts them. `releaseAll` calls
   * `onInterrupt` while they are still down, then lifts them, after which the returned function
   * does nothing.
   */
  holdPointerModifiers(onInterrupt?: () => void): () => void;
  /** Captures the person's modifiers for one multi-step gesture, such as a two-finger scroll. */
  startPointerGesture(): RemotePointerGesture;
  /** Runs `fn` with nothing held on the remote, then presses back what was down. */
  withoutModifiers(fn: () => void): void;
  /** A press or lift reported by noVNC's keyboard handler. */
  keyEvent(keysym: number, code: string | undefined, down: boolean): void;
  /** Lifts every modifier, lets go of every held one and stops repeat. `keepHeld` keeps them held. */
  releaseAll(options?: { keepHeld?: boolean }): void;
  /** The phone keyboard closed: stops repeat and lifts its keys. Held modifiers and drags stay. */
  keyboardClosed(): void;
  /** Calls `listener` on each modifier change. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
};

export function createRemoteKeys(
  rfb: {
    viewOnly?: boolean;
    sendKey: (keysym: number, code?: string, down?: boolean) => void;
    /** noVNC's socket, read to pause a held key while the link is stalled. */
    _sock?: {
      _websocket?: {
        bufferedAmount: number;
        addEventListener(type: "message", listener: () => void): void;
        removeEventListener(type: "message", listener: () => void): void;
      } | null;
    } | null;
  },
  options?: {
    onChange?: () => void;
    /** noVNC's code point to keysym lookup, for a held Shift on letters beyond Latin-1. */
    lookupKeysym?: (codePoint: number) => number;
  },
): RemoteKeys;
