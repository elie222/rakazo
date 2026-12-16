import type { ComposerMentionRange } from "./composer-mentions.js";

export interface ComposerListContinuation {
  text: string;
  caret: number;
}

const TASK_LIST_LINE = /^([ \t]*)([-*+])([ \t]+\[[ xX]\])([ \t]+)/;
const BULLET_LIST_LINE = /^([ \t]*)([-*+])([ \t]+)/;
const NUMBERED_LIST_LINE = /^([ \t]*)(\d{1,9})([.)])([ \t]+)/;

function matchListLine(line: string): { prefixLength: number; nextPrefix: string } | null {
  const task = TASK_LIST_LINE.exec(line);
  if (task) {
    const [, indent = "", bullet = "-", , spacing = " "] = task;
    return {
      prefixLength: task[0].length,
      nextPrefix: `${indent}${bullet} [ ]${spacing}`,
    };
  }
  const bullet = BULLET_LIST_LINE.exec(line);
  if (bullet) {
    return {
      prefixLength: bullet[0].length,
      nextPrefix: bullet[0],
    };
  }
  const numbered = NUMBERED_LIST_LINE.exec(line);
  if (numbered) {
    const [, indent = "", digits = "1", delimiter = ".", spacing = " "] = numbered;
    return {
      prefixLength: numbered[0].length,
      nextPrefix: `${indent}${Number.parseInt(digits, 10) + 1}${delimiter}${spacing}`,
    };
  }
  return null;
}

/**
 * Continue a bulleted, task, or numbered Markdown list when inserting a newline.
 * Pressing newline on an empty list item clears the marker to exit the list.
 * Returns null when the caret is not on a list item or sits inside/before its marker.
 */
export function continueComposerListOnNewline(
  text: string,
  selectionStart: number,
  selectionEnd = selectionStart,
): ComposerListContinuation | null {
  const start = Math.max(0, Math.min(selectionStart, selectionEnd, text.length));
  const end = Math.max(0, Math.min(Math.max(selectionStart, selectionEnd), text.length));

  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEndIndex = text.indexOf("\n", start);
  const lineEnd = lineEndIndex === -1 ? text.length : lineEndIndex;
  const line = text.slice(lineStart, lineEnd);

  const match = matchListLine(line);
  if (!match) return null;

  const contentStart = lineStart + match.prefixLength;
  if (start < contentStart) return null;

  // Empty list marker with no selection exits the list instead of adding another blank item.
  if (start === end && line.slice(match.prefixLength).trim().length === 0) {
    return {
      text: text.slice(0, lineStart) + text.slice(lineEnd),
      caret: lineStart,
    };
  }

  const inserted = `\n${match.nextPrefix}`;
  return {
    text: text.slice(0, start) + inserted + text.slice(end),
    caret: start + inserted.length,
  };
}

/**
 * Detect a single-newline insertion in an already-mutated text change (used by mobile
 * TextInput where Return arrives through onChangeText rather than a cancelable keydown).
 */
export function continueComposerListAfterInsertedNewline(
  previous: string,
  next: string,
  beforeSelection?: ComposerMentionRange | null,
): ComposerListContinuation | null {
  if (previous === next) return null;

  if (beforeSelection) {
    const start = Math.max(
      0,
      Math.min(beforeSelection.start, beforeSelection.end, previous.length),
    );
    const end = Math.max(
      0,
      Math.min(Math.max(beforeSelection.start, beforeSelection.end), previous.length),
    );
    if (`${previous.slice(0, start)}\n${previous.slice(end)}` === next) {
      return continueComposerListOnNewline(previous, start, end);
    }
  }

  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - suffix - 1] === next[next.length - suffix - 1]
  ) {
    suffix += 1;
  }
  if (next.slice(prefix, next.length - suffix) !== "\n") return null;
  return continueComposerListOnNewline(previous, prefix, previous.length - suffix);
}
