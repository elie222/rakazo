const DIGIT_RUN = /\d+(?:[ .-]\d+)*/g;
const LABELLED_SECRET =
  /(\b(?:password|passcode|pin)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|\S+)/gi;

function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const isCardLength = (digits: string) => digits.length >= 13 && digits.length <= 19;

/** Redacts the card numbers inside one run of digit groups, such as "4111 1111 1111 1111 1226". */
function redactRun(run: string): string {
  const groups = [...run.matchAll(/\d+/g)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    digits: m[0],
  }));
  let out = "";
  let at = 0;
  for (let i = 0; i < groups.length; i++) {
    const startGroup = groups[i];
    if (!startGroup) continue;
    let hit: { start: number; end: number } | undefined;
    let digits = "";
    // A window of whole groups, so an expiry or CVV in its own group cannot hide the card.
    for (let j = i; j < groups.length && digits.length <= 19; j++) {
      const group = groups[j];
      if (!group) break;
      digits += group.digits;
      if (isCardLength(digits) && luhnValid(digits)) {
        hit = { start: startGroup.start, end: group.end };
      }
    }
    // Inside one group longer than a card number, only its two ends can be one.
    if (!hit && startGroup.digits.length > 19) {
      for (let len = 19; len >= 13 && !hit; len--) {
        if (luhnValid(startGroup.digits.slice(0, len))) {
          hit = { start: startGroup.start, end: startGroup.start + len };
        } else if (luhnValid(startGroup.digits.slice(-len))) {
          hit = { start: startGroup.end - len, end: startGroup.end };
        }
      }
    }
    if (hit && hit.start >= at) {
      out += `${run.slice(at, hit.start)}[card]`;
      at = hit.end;
      while (i + 1 < groups.length && (groups[i + 1]?.start ?? at) < at) i++;
    }
  }
  return out + run.slice(at);
}

/**
 * Removes what a model call should never see in untrusted snippets: Luhn-valid card numbers
 * (13 to 19 digits, spaces, dots or dashes between groups, any Unicode digits) and the value after
 * "password:", "passcode:" or "PIN:", quoted or not. One-time codes stay: they expire in minutes
 * and mark security messages.
 */
export function redactForModel(text: string): string {
  return text
    .normalize("NFKC")
    .replace(DIGIT_RUN, redactRun)
    .replace(LABELLED_SECRET, "$1[secret]");
}
