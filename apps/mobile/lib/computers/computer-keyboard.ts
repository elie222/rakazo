// The second flag tells older screen pages this app has its own Paste, so they hide their copy.
// Newer pages have no Paste of their own.
export const NATIVE_COMPUTER_KEYBOARD_BOOT =
  "window.__rakazoNativeKeys=true;window.__rakazoNativePaste=true;true;";

export type ComputerKeyName =
  | "Escape"
  | "Tab"
  | "Return"
  | "Backspace"
  | "ArrowLeft"
  | "ArrowUp"
  | "ArrowRight"
  | "ArrowDown";

export type ComputerKeyboardCommand =
  /** `replacement` marks text an input method rewrote, which must not use a held modifier. */
  | { type: "text"; text: string; replacement?: boolean }
  | { type: "backspace"; count: number }
  | { type: "key"; name: ComputerKeyName; control?: boolean }
  | { type: "char"; text: string; control?: boolean }
  /** The phone keyboard opened or closed. Older images ignore this. */
  | { type: "keyboard"; open: boolean }
  /** Through the remote clipboard, so its line breaks are not typed as Enter. */
  | { type: "paste"; text: string };

/**
 * Keep the common prefix and replace the suffix from the remote caret at the end.
 * An input method can rewrite text it has already reported. Count Backspaces in
 * code points, as the remote receives them.
 */
export function computerKeyboardChanges(
  oldValue: string,
  newValue: string,
): { backspaces: number; text: string } {
  let prefix = 0;
  for (const character of oldValue) {
    if (character.codePointAt(0) !== newValue.codePointAt(prefix)) break;
    prefix += character.length;
  }
  return {
    backspaces: Array.from(oldValue.slice(prefix)).length,
    text: newValue.slice(prefix),
  };
}

export function commandsForKeyboardChange(
  changes: { backspaces: number; text: string },
  control: boolean,
): ComputerKeyboardCommand[] {
  const commands: ComputerKeyboardCommand[] = [];
  const characters = Array.from(changes.text.replace(/\r\n/g, "\n"));
  // Ctrl goes only with one newly typed character, never with a correction or longer input.
  const replacement = changes.backspaces > 0;
  let controlPending = control && !replacement && characters.length === 1;
  if (replacement) commands.push({ type: "backspace", count: changes.backspaces });

  let plain = "";
  const flush = () => {
    if (!plain) return;
    commands.push(
      replacement ? { type: "text", text: plain, replacement } : { type: "text", text: plain },
    );
    plain = "";
  };
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index] ?? "";
    if (character === "\r" || character === "\n") {
      flush();
      commands.push(
        controlPending
          ? { type: "key", name: "Return", control: true }
          : { type: "key", name: "Return" },
      );
      controlPending = false;
      continue;
    }
    if (controlPending) {
      flush();
      commands.push({ type: "char", text: character, control: true });
      controlPending = false;
      continue;
    }
    plain += character;
  }
  flush();
  return commands;
}

/** A value as a JS expression in injected code. The escapes keep it from breaking out of the script. */
function scriptValue(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function computerKeyboardScript(command: ComputerKeyboardCommand): string {
  return `window.rakazoComputerKeyboard?.run(${scriptValue(command)});true;`;
}

export const COMPUTER_KEYBOARD_READY_MESSAGE = "rakazo-computer-keyboard-ready";

const COMPUTER_KEYBOARD_READY_POLLS = 300;
const PASTE_READY_SUFFIX = ":paste";

export function computerKeyboardReadyProbe(session: string): string {
  const ready = `${COMPUTER_KEYBOARD_READY_MESSAGE}:${session}`;
  const message = scriptValue(ready);
  const pasteMessage = scriptValue(`${ready}${PASTE_READY_SUFFIX}`);
  return `(function(){var left=${COMPUTER_KEYBOARD_READY_POLLS};function tick(){var bridge=window.rakazoComputerKeyboard;if(bridge&&typeof bridge.run==="function"&&window.ReactNativeWebView){window.ReactNativeWebView.postMessage(bridge.capabilities&&bridge.capabilities.paste===true?${pasteMessage}:${message});return;}left-=1;if(left>0)setTimeout(tick,100);}tick();})();true;`;
}

/** What this screen page's keyboard bridge can do, or null for any other message. */
export function computerKeyboardReadiness(
  data: string,
  session: string,
): { paste: boolean } | null {
  const ready = `${COMPUTER_KEYBOARD_READY_MESSAGE}:${session}`;
  if (data === ready) return { paste: false };
  if (data === `${ready}${PASTE_READY_SUFFIX}`) return { paste: true };
  return null;
}

const LINE_BREAK = /\r\n|\r|\n/g;
const HAS_LINE_BREAK = /[\r\n]/;

/**
 * Typed input with a line break and something more. From a keyboard, a lone line break is the
 * Enter key.
 */
export function isMultiLineInsert(text: string): boolean {
  const lines = text.split(LINE_BREAK);
  return lines.length > 2 || (lines.length === 2 && lines.join("") !== "");
}

export type ComputerPastePlan =
  | { kind: "paste"; text: string }
  | { kind: "type"; text: string }
  | { kind: "refuse" };

/**
 * A screen page with the paste command takes any text, lines and all, as UTF-8, and the app
 * pasted into deals with the line breaks. Without it the text can only be typed, which would
 * press Enter at each line break, so text with one is refused there.
 */
export function computerPastePlan(text: string, pasteSupported: boolean): ComputerPastePlan {
  if (pasteSupported) return { kind: "paste", text };
  return HAS_LINE_BREAK.test(text) ? { kind: "refuse" } : { kind: "type", text };
}

/** Hold commands until the screen page has installed the keyboard bridge, then flush in order. */
export function createComputerKeyboardBridge(): {
  push(command: ComputerKeyboardCommand): ComputerKeyboardCommand[];
  ready(): ComputerKeyboardCommand[];
  isReady(): boolean;
} {
  let accepting = false;
  const pending: ComputerKeyboardCommand[] = [];
  return {
    push(command) {
      if (!accepting) {
        pending.push(command);
        return [];
      }
      return [command];
    },
    ready() {
      if (accepting) return [];
      accepting = true;
      const flushed = pending.slice();
      pending.length = 0;
      return flushed;
    },
    isReady() {
      return accepting;
    },
  };
}
