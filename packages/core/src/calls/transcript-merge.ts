/** Trims, collapses whitespace runs to one space, and composes accents (NFC). */
export function normalizedTranscript(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ");
}

/**
 * Scripts written without spaces between words. Every character there is a letter, so
 * the whole-word rule cannot tell where a word ends; they count as word boundaries.
 * The prolonged sound mark (U+30FC) is Script=Common but is used inside Japanese words,
 * and CJK and full-width punctuation sits between those words with no space either.
 */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}ー\u3001-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/u;

function isUnspacedCharacter(char: string | undefined): boolean {
  return char !== undefined && UNSPACED_SCRIPT.test(char);
}

/** Last code point of a string, read from its last two UTF-16 units only. */
function lastCharacter(text: string): string | undefined {
  return Array.from(text.slice(-2)).at(-1);
}

/** Last character, read as its base letter when combining marks follow it. */
function lastBaseCharacter(text: string): string | undefined {
  return lastCharacter(text.replace(/\p{M}+$/u, ""));
}

function firstCharacter(text: string): string {
  return String.fromCodePoint(text.codePointAt(0) ?? 0);
}

function startsWithWholePrefix(text: string, prefix: string): boolean {
  const head = prefix.toLowerCase();
  const tail = text.toLowerCase();
  if (!tail.startsWith(head)) return false;
  // Index by code point. A supplementary-plane letter is two UTF-16 units, and
  // the first half alone is not a letter.
  const point = tail.codePointAt(head.length);
  if (point === undefined) return true;
  const next = String.fromCodePoint(point);
  if (isUnspacedCharacter(next) || isUnspacedCharacter(lastCharacter(head))) return true;
  // Punctuation ends the retained word. Letters, combining marks, numbers, and "_" continue it.
  return !/[\p{L}\p{M}\p{N}_]/u.test(next);
}

/** Appends one transcript to another, with no space between two unspaced-script characters. */
export function joinTranscript(left: string, right: string): string {
  const head = normalizedTranscript(left);
  const tail = normalizedTranscript(right);
  if (!head) return tail;
  if (!tail) return head;
  if (isUnspacedCharacter(lastBaseCharacter(head)) && isUnspacedCharacter(firstCharacter(tail))) {
    return head + tail;
  }
  return `${head} ${tail}`;
}

/**
 * Joins text carried from an earlier recognizer session with a restarted one at their
 * longest whole-word overlap, since a restart may replay words already heard.
 */
export function combineTranscript(prefix: string, speechText: string): string {
  const carried = normalizedTranscript(prefix);
  // Recognizers may send an accent precomposed or as a combining mark; compare one form.
  const tail = speechText.normalize("NFC").trim();
  if (!carried) return tail;
  if (!tail) return carried;
  if (startsWithWholePrefix(tail, carried)) return tail;
  const normalizedTail = normalizedTranscript(tail);
  const start = overlapStart(carried, normalizedTail);
  if (start !== undefined) return carried.slice(0, start) + normalizedTail;
  // A full stop the earlier session added at its end may be missing from the replay.
  const head = withoutEndMarks(carried);
  if (head && head !== carried) {
    const bare = overlapStart(head, normalizedTail);
    if (bare !== undefined) {
      // A replay that adds no words keeps the carried mark, such as a question's "?".
      if (head.slice(bare).toLowerCase() === normalizedTail.toLowerCase()) return carried;
      return head.slice(0, bare) + normalizedTail;
    }
  }
  return joinTranscript(carried, normalizedTail);
}

const END_MARKS = new Set([".", "!", "?", "。", "！", "？"]);

/** Drops trailing sentence marks with a scan, not a regex that backtracks on long runs of them. */
function withoutEndMarks(text: string): string {
  let end = text.length;
  while (end > 0 && END_MARKS.has(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** Where the longest whole-word suffix of `head` that `tail` starts with begins. */
function overlapStart(head: string, tail: string): number | undefined {
  // The overlap is a prefix of `tail`, so only the end of `head` can hold it. Lowercasing can
  // double a character's length ("İ"), hence the margin. This keeps the work bounded by the new
  // session's text instead of the whole transcript carried so far.
  for (let start = Math.max(0, head.length - 2 * tail.length); start < head.length; start += 1) {
    const before = lastCharacter(head.slice(Math.max(0, start - 2), start));
    const overlap = head.slice(start);
    if (start > 0 && !/\s/u.test(before ?? "")) {
      // No spaces to mark a word start: a short overlap there may be coincidence
      // ("今日" then "日本" is not "今日本"), so it needs a clause break or 3+ characters.
      const unspaced = isUnspacedCharacter(before) || isUnspacedCharacter(firstCharacter(overlap));
      if (!unspaced) continue;
      if (!/[。、！？，!?,.]/u.test(before ?? "") && Array.from(overlap).length < 3) continue;
    }
    if (startsWithWholePrefix(tail, overlap)) return start;
  }
  return undefined;
}
