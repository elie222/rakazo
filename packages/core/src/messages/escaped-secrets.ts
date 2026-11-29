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
 * The escape tokens a forward scan of `text` finds: at each backslash no earlier token covers,
 * the escape it starts. A token's other half starts no escape of its own, and a cut escape that
 * names no character starts no token, as `readEscapes` reads nothing there either.
 */
function escapeTokens(text: string): Range[] {
  const tokens: Range[] = [];
  for (let at = text.indexOf("\\"); at !== -1; ) {
    const unit = escapeAt(text, at);
    if (unit) {
      tokens.push([at, unit.end]);
      at = text.indexOf("\\", unit.end);
    } else {
      at = text.indexOf("\\", at + 1);
    }
  }
  return tokens;
}

/** The token in `tokens` that `at` sits in, or nothing. Tokens are sorted and sit apart. */
function escapeTokenAt(tokens: readonly Range[], at: number): Range | undefined {
  let low = 0;
  let high = tokens.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const [from, to] = tokens[middle]!;
    if (at < from) high = middle;
    else if (at >= to) low = middle + 1;
    else return tokens[middle];
  }
  return undefined;
}

/**
 * The stretches with each border moved off the middle of a JSON escape, so an escape stays
 * whole: a value matched as written may end on the backslash of the escape that writes the
 * character after it, and the marker written there would leave half an escape behind. Each
 * border moves within the escape's own token, so a JSON string's closing quote, which no
 * escape covers, stays outside. What the marker covers, it covers whole.
 */
function escapeWholeRanges(ranges: readonly Range[], tokens: readonly Range[]): Range[] {
  return joinedRanges(
    ranges.map(([start, end]): Range => {
      const endToken = escapeTokenAt(tokens, end);
      if (endToken && endToken[0] < end) end = endToken[1];
      const startToken = escapeTokenAt(tokens, start);
      if (startToken && startToken[0] < start) start = startToken[0];
      return [start, end];
    }),
    [],
  );
}

/**
 * Where the values sit in `text`: as written, and in what its JSON escapes read as, `layers`
 * deep. What a deeper reading hides is the same text, so its stretches come back to where they
 * are written, each border on the character it reads from. A stretch a deeper reading found
 * never splits an escape of this text; only a stretch matched as written can. The caller
 * widens the stretches once, against this text's own tokens, before anything is hidden.
 */
function hiddenRanges(text: string, secrets: readonly string[], layers: number): Range[] {
  const escaped = readEscapes(text);
  if (layers === 0 || !escaped) return redactedRanges(text, secrets);
  return joinedRanges(
    redactedRanges(text, secrets),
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
 * written, it would be found one line at a time, and its short first line would stay. The
 * stretches widen on this text's own tokens, so the marker covers each escape whole and never
 * takes a JSON string's closing quote with it. Only the characters of a value give way to the
 * marker, so the text around it reads as it was written.
 */
export function redactSecretsInJsonEscapes(text: string, secrets: readonly string[]): string {
  return hideRanges(
    text,
    escapeWholeRanges(hiddenRanges(text, secrets, MAX_ESCAPE_LAYERS), escapeTokens(text)),
  );
}
