// Reading a text. A real relay reads the phone's messages; the rules are the same.

/** The WebOTP format's last line: `@host #code`, or `@top #code @frame` for an embedded page. */
const ORIGIN_BOUND = /(?:^|\n)@([a-z0-9.-]+) #([0-9]{4,8})(?: @([a-z0-9.-]+))?\s*$/i;
const CODE_WORDS = /\b(code|passcode|otp|verification|verify|one[- ]time|pin|login|sign[- ]in)\b/i;
// Not part of a longer number or amount; a full stop or comma may end the sentence.
const CODE = /(?<![0-9A-Za-z.,$€£])([0-9]{4,8})(?![0-9A-Za-z]|[.,][0-9])/g;
/** A text that could approve money moving or an account change is never typed by a bot. */
const SENSITIVE =
  /\b(pay(ment)?|transfer|transaction|withdraw(al)?|purchase|charge|approve|authori[sz]e|reset|new device|change (your )?(password|email|phone|number))\b/gi;

/** "Do not share this code with anyone" and the like. */
const KEEP_IT_TO_YOURSELF =
  /\b(?:do not|don't|never)\s+(?:share|transfer|forward|give|send|disclose|tell)\s+(?:this|the|your)\s+(?:code|one[- ]time code|otp|passcode|pin)(?:\s+(?:with|to)\s+(?:anyone|anybody|others|other people|someone))?\b/gi;

/**
 * Whether a word of SENSITIVE stands outside every warning to keep the code to yourself: such a
 * warning mentions a transfer but approves nothing. The text is only searched, never changed.
 */
function isSensitive(text: string) {
  const warnings = [...text.matchAll(KEEP_IT_TO_YOURSELF)].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );
  return [...text.matchAll(SENSITIVE)].some(
    (match) =>
      !warnings.some(([from, to]) => match.index >= from && match.index + match[0].length <= to),
  );
}

export function readText(text: string) {
  const sensitive = isSensitive(text);
  const bound = ORIGIN_BOUND.exec(text);
  if (bound)
    return {
      method: "origin_bound" as const,
      code: bound[2]!,
      boundHost: bound[1]!.toLowerCase(),
      ...(bound[3] ? { iframeHost: bound[3].toLowerCase() } : {}),
      sensitive,
    };
  if (!CODE_WORDS.test(text)) return undefined;
  const codes = [...text.matchAll(CODE)].map((match) => match[1]!);
  // Two different numbers could be a code and an amount: a person reads that one.
  if (new Set(codes).size !== 1) return undefined;
  return { method: "generic" as const, code: codes[0]!, sensitive };
}
