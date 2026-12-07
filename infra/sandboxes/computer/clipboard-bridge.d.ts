/** Clipboard helpers for the chrome-less noVNC embed. No key is caught, held or replaced. */

export const PASTE_REFUSED: string;
/** Starts every real copy the computer sends. */
export const REMOTE_COPY_MARK: string;
/** Starts the host's text for the computer's clipboard. */
export const REMOTE_PASTE_MARK: string;
/** Starts text the computer pastes itself once it holds it. */
export const REMOTE_PASTE_NOW_MARK: string;
/** The desktop name of a computer that reads the marks. */
export const REMOTE_CLIPBOARD_DESKTOP: string;

export function isMultiLineText(text: string): boolean;

export function isRfbConnected(rfb: { _rfbConnectionState?: string } | null | undefined): boolean;

type EventTargetLike = {
  addEventListener: (
    type: string,
    listener: (event: object) => void,
    options?: boolean | { capture?: boolean },
  ) => void;
  removeEventListener: (
    type: string,
    listener: (event: object) => void,
    options?: boolean | { capture?: boolean },
  ) => void;
};

type ClipboardRfb = {
  viewOnly?: boolean;
  clipboardPasteFrom?: (text: string) => void;
  _rfbConnectionState?: string;
  addEventListener?: (type: string, listener: (event?: object) => void) => void;
  removeEventListener?: (type: string, listener: (event?: object) => void) => void;
};

/**
 * Pastes text a phone's keyboard produced, line breaks and all, by having the computer paste it
 * once it holds it. `before` runs only when the text is really going in, right before it. Text
 * too large for the clipboard is refused with a notice. False when nothing went: the keyboard
 * types the text instead.
 */
export type PasteFlow = (text: string, options?: { before?: () => void }) => boolean;

export function createPasteFlow(
  rfb: ClipboardRfb,
  options?: {
    notice?: { hidden: boolean; textContent: string | null } | null;
  },
): PasteFlow;

export function attachRemoteClipboardCopy(
  rfb: EventTargetLike | null | undefined,
  options?: {
    accepts?: () => boolean;
    clipboard?: { writeText?: (text: string) => Promise<void> } | null;
    windowTarget?: unknown;
  },
): () => void;

/** Sends a phone clipboard change to the computer when the person returns, without pasting. */
export function attachHostClipboardSync(
  rfb: ClipboardRfb,
  options?: {
    clipboard?: {
      readText?: () => Promise<string>;
      writeText?: (text: string) => Promise<void>;
    } | null;
    documentTarget?: unknown;
    windowTarget?: unknown;
  },
): () => void;

/**
 * Gives the computer the host text the app posts ({ rakazoClipboard: text }), without pressing
 * anything. On focus it asks the app to read ({ rakazoClipboardCheck: true }); the app offers any
 * new text, and says { rakazoClipboardEmpty: true } or { rakazoClipboardUnread: true } when it has
 * none to offer, and a computer copy the PC clipboard refused then goes to the PC.
 */
export function attachParentClipboard(
  rfb: ClipboardRfb,
  options?: {
    clipboard?: { writeText?: (text: string) => Promise<void> } | null;
    windowTarget?: unknown;
    notice?: { hidden: boolean; textContent: string | null } | null;
  },
): () => void;
