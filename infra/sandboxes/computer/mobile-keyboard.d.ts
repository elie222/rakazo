import type { RemoteKeys } from "./remote-keys.js";

export function mobileInputChanges(
  oldValue: string,
  newValue: string,
  selectionStart?: number | null,
): { backspaces: number; text: string };

export function isTouchBrowser(
  navigatorLike?: { maxTouchPoints?: number },
  windowLike?: object,
): boolean;

/**
 * Wires the Keys panel's `[data-key]` buttons to the remote keys, with the held modifiers and the
 * repeat of a held arrow, Backspace or Delete. Returns a function that removes it.
 */
export function attachRemoteKeyBar(
  keyBar: unknown,
  options: {
    keys: Pick<RemoteKeys, "tap" | "toggleModifier" | "startRepeat">;
    documentTarget?: unknown;
  },
): () => void;

export function attachMobileKeyboard(
  rfb: {
    viewOnly?: boolean;
    focusOnClick?: boolean;
    sendKey: (keysym: number, code?: string, down?: boolean) => void;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  },
  options: {
    button: unknown;
    input: unknown;
    /** The named keys. The dock shows it and renders its modifier state. */
    keyBar?: unknown;
    /** Everything else that must keep receiving taps while the keyboard is open. */
    chromeRoot?: { contains(target: unknown): boolean } | null;
    /** Shared with the trackpad and dock. Created here when the host passes none. */
    keys?: RemoteKeys;
    Keyboard: unknown;
    backspaceKeysym: number;
    lookupKeysym: (codePoint: number) => number;
    /**
     * Text the phone keyboard inserted as a paste, or with several lines, and the native app's
     * paste command. `before` removes what the text replaced, and runs only if the text really
     * goes in. False when nothing went, and the text is typed instead. Its presence is what the
     * bridge advertises as `paste`.
     */
    pasteText?: (text: string, options?: { before?: () => void }) => boolean;
    /** The phone keyboard opened or closed, from the field on the web or the app's command. */
    onKeyboardChange?: (open: boolean) => void;
    /** The Keyboard button was used, so the dock is about to move under the finger. */
    onKeyboardToggle?: () => void;
    documentTarget?: unknown;
    windowTarget?: unknown;
  },
): () => void;
