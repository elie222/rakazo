const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CARD_CANDIDATE_PATTERN = /\b(?:\d[ -]?){13,19}\b/g;
const PHONE_PATTERN = /(?<![A-Za-z0-9])(?:\+?\d[\d\s().-]{6,18}\d)(?![A-Za-z0-9])/g;
const TOKEN_PATTERN = /\[([A-Z0-9_]+_\d+)\]/g;

export interface CustomPiiPattern {
  label: string;
  pattern: RegExp;
}

export interface PiiReplacementMeta {
  type: string;
  token: string;
}

export interface PseudonymizeResult {
  text: string;
  /** Audit-safe replacement records containing only types and tokens (never raw values). */
  replacements: PiiReplacementMeta[];
}

export interface PiiPseudonymizer {
  pseudonymize: (text: string) => PseudonymizeResult;
  reidentify: (text: string) => string;
  size: () => number;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function normalizeGlobalRegex(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

/**
 * Create a scope-local, deterministic PII pseudonymizer following #8020.
 * Identical identifiers map to the same token across calls within the same scope.
 * Raw values are retained only inside the instance for explicit authorized re-identification.
 */
export function createPiiPseudonymizer(options?: {
  customPatterns?: readonly CustomPiiPattern[];
}): PiiPseudonymizer {
  const keyToToken = new Map<string, string>();
  const tokenToRaw = new Map<string, string>();
  const counters = new Map<string, number>();

  function assignToken(type: string, normalizedKey: string, rawValue: string): string {
    const mapKey = `${type}:${normalizedKey}`;
    const existing = keyToToken.get(mapKey);
    if (existing) return existing;
    const next = (counters.get(type) ?? 0) + 1;
    counters.set(type, next);
    const token = `[${type}_${next}]`;
    keyToToken.set(mapKey, token);
    tokenToRaw.set(token.slice(1, -1), rawValue);
    return token;
  }

  function pseudonymize(input: string): PseudonymizeResult {
    const replacements: PiiReplacementMeta[] = [];
    let text = input;

    // Apply custom patterns before generic numeric detectors so specific IDs keep their labels.
    for (const rule of options?.customPatterns ?? []) {
      const label = rule.label
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_]/g, "_");
      if (!label) continue;
      const regex = normalizeGlobalRegex(rule.pattern);
      text = text.replace(regex, (match) => {
        const token = assignToken(label, match, match);
        replacements.push({ type: label, token });
        return token;
      });
    }

    text = text.replace(EMAIL_PATTERN, (match) => {
      const token = assignToken("EMAIL", match.toLowerCase(), match);
      replacements.push({ type: "EMAIL", token });
      return token;
    });

    text = text.replace(CARD_CANDIDATE_PATTERN, (match) => {
      const digits = match.replace(/\D/g, "");
      if (digits.length < 13 || digits.length > 19 || !passesLuhn(digits)) {
        return match;
      }
      const token = assignToken("CARD", digits, match);
      replacements.push({ type: "CARD", token });
      return token;
    });

    text = text.replace(PHONE_PATTERN, (match) => {
      const digits = match.replace(/\D/g, "");
      if (digits.length < 7 || digits.length > 15) return match;
      const token = assignToken("PHONE", digits, match);
      replacements.push({ type: "PHONE", token });
      return token;
    });

    return { text, replacements };
  }

  function reidentify(input: string): string {
    return input.replace(TOKEN_PATTERN, (full, inner: string) => tokenToRaw.get(inner) ?? full);
  }

  return {
    pseudonymize,
    reidentify,
    size: () => tokenToRaw.size,
  };
}
