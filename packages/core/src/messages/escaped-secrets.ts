import { hideRanges, redactedRanges } from "./events.js";

/**
 * How many layers of JSON escapes are read. A field can carry JSON as text, which keeps a value
 * behind one layer of escapes, and text that quotes that field keeps it behind two.
 */
const MAX_ESCAPE_LAYERS = 3;

const FOUR_HEX_DIGITS = /^[0-9a-fA-F]{4}$/;
const ESCAPED_CHARACTERS = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

type Range = [number, number];

/** The character the JSON escape that starts at `at` writes, and where in `text` the escape ends. */
function escapeAt(text: string, at: number): { read: string; end: number } | undefined {
  const after = text[at + 1];
  if (after === "u") {
    const digits = text.slice(at + 2, at + 6);
    // A cut payload can end inside the escape.
    if (!FOUR_HEX_DIGITS.test(digits)) return undefined;
    return { read: String.fromCharCode(Number.parseInt(digits, 16)), end: at + 6 };
  }
  const read = after === undefined ? undefined : ESCAPED_CHARACTERS.get(after);
  return read === undefined ? undefined : { read, end: at + 2 };
}

/**
 * `text` with each JSON escape read as the character it writes, and where in `text` each
 * character read begins. A backslash that begins no JSON escape is a character of its own.
 * Nothing where no escape was read.
 */
function readEscapes(text: string): { read: string; starts: Uint32Array } | undefined {
  if (!text.includes("\\")) return undefined;
  // One entry per character read, and one for the end of the last.
  const starts = new Uint32Array(text.length + 1);
  const parts: string[] = [];
  let copied = 0;
  let units = 0;
  const keep = (until: number) => {
    parts.push(text.slice(copied, until));
    for (; copied < until; copied += 1) starts[units++] = copied;
  };
  for (let at = text.indexOf("\\"); at !== -1; at = text.indexOf("\\", copied)) {
    keep(at);
    const unit = escapeAt(text, at);
    starts[units++] = at;
    parts.push(unit?.read ?? "\\");
    copied = unit?.end ?? at + 1;
  }
  keep(text.length);
  starts[units] = text.length;
  const read = parts.join("");
  return read === text ? undefined : { read, starts };
}

/**
 * Both lists of stretches as one, in order. Each is sorted with its stretches apart, as
 * `redactedRanges` gives them. A stretch that overlaps the last one kept joins it.
 */
function joinedRanges(first: readonly Range[], second: readonly Range[]): Range[] {
  const joined: Range[] = [];
  let firstAt = 0;
  let secondAt = 0;
  while (firstAt < first.length || secondAt < second.length) {
    const fromFirst =
      secondAt >= second.length ||
      (firstAt < first.length && first[firstAt]![0] <= second[secondAt]![0]);
    const [start, end] = fromFirst ? first[firstAt++]! : second[secondAt++]!;
    const last = joined.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else joined.push([start, end]);
  }
  return joined;
}

/**
 * Where the values sit in `text`: as written, and in what its JSON escapes read as, `layers`
 * deep. What a deeper reading hides is the same text, so its stretches come back to where they
 * are written.
 */
function hiddenRanges(text: string, secrets: readonly string[], layers: number): Range[] {
  const written = redactedRanges(text, secrets);
  if (layers === 0) return written;
  const escaped = readEscapes(text);
  if (!escaped) return written;
  return joinedRanges(
    written,
    hiddenRanges(escaped.read, secrets, layers - 1).map(([start, end]) => [
      escaped.starts[start]!,
      escaped.starts[end]!,
    ]),
  );
}

/**
 * `redactSecrets` for a text that may carry a value inside JSON text of its own, as an event
 * field does when another program writes JSON into it. There a value sits behind JSON escapes,
 * in any spelling a serializer writes (`\n`, `\u00e9`, a surrogate pair, `\/`), and text that
 * quotes that field keeps it behind them once more. So the text is read through its escapes
 * before the values are matched, and a multi-line value is found whole there: matched only as
 * written, it would be found one line at a time, and its short first line would stay. Only the
 * characters of a value give way to the marker, so the text around it reads as it was written.
 */
export function redactSecretsInJsonEscapes(text: string, secrets: readonly string[]): string {
  return hideRanges(text, hiddenRanges(text, secrets, MAX_ESCAPE_LAYERS));
}
