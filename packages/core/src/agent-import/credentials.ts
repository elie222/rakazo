/**
 * Text shaped like a well-known credential. Imported Markdown sometimes holds a key someone
 * pasted into a prompt or a note; an item with one starts unticked and says so, so it never
 * reaches a bot without the user choosing it. The text itself is never changed.
 *
 * Generic shapes such as `sk-` and labeled header values must also look random to avoid
 * flagging common placeholders. A false positive only unticks an item.
 */
const SHAPES: { pattern: RegExp; random?: boolean }[] = [
  // OpenAI, Anthropic, OpenRouter and other `sk-` keys (`sk-proj-`, `sk-ant-`, `sk-or-v1-`).
  {
    pattern: /(?<![\w-])sk-(?:ant-(?:api\d\d-)?|or-v1-|proj-)?([A-Za-z0-9_-]{20,})/g,
    random: true,
  },
  // A prefix with its own separator starts after anything but a letter or digit, so a key inside
  // `_emphasis_` or after `NAME_` is still found.
  { pattern: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{36,}/g },
  { pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}/g },
  { pattern: /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/g },
  // AWS access key ids, long-term (AKIA) and temporary (ASIA).
  { pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  { pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g },
  { pattern: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g },
  // Stripe live secret and restricted keys.
  { pattern: /(?<![A-Za-z0-9])[rs]k_live_[A-Za-z0-9]{20,}/g },
  // Webhook signing secrets, including the ones this server gives task callbacks.
  { pattern: /(?<![A-Za-z0-9])whsec_[A-Za-z0-9+/]{24,}/g },
  // Rakazo server API keys and page-app tokens.
  { pattern: /(?<![A-Za-z0-9])rk(?:z|pa)_[A-Za-z0-9_-]{20,}/g },
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { pattern: /\bbearer\s+([A-Za-z0-9._~+/-]{24,}=*)/gi, random: true },
];

// Leave the value available to scan as a header if it starts a new line.
// Include the first colon in the token so a URL scheme fails validation.
const API_KEY_HEADER =
  /(?:\b|_)api[-_]?key["'`]?[ \t]*:[ \t]*(?:\r?\n[ \t]*)?["'`]?(?=([^\s"'`,:;)\]}]+:?))/gi;
const API_KEY_VALUE = /^([A-Za-z0-9_+/-][A-Za-z0-9._+/-]{22,}[A-Za-z0-9_+/-])=*[.!?]*$/;

function random(value: string): boolean {
  return /[A-Za-z]/.test(value) && /\d/.test(value) && new Set(value).size > 4;
}

/** Never returns the value. */
export function looksLikeCredential(text: string): boolean {
  for (const { pattern, random: needsRandom } of SHAPES) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (!needsRandom || random(match[1] ?? match[0])) return true;
    }
  }
  for (const [, token] of text.matchAll(API_KEY_HEADER)) {
    const value = token?.match(API_KEY_VALUE)?.[1];
    if (value && random(value)) return true;
  }
  return false;
}

const BARE_TOKEN =
  /(?<![\w+/.-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[A-Za-z0-9_-]{32,}(?![\w+.=-])/g;

/**
 * A whole word that is a long random token with no known prefix, such as the key a bot webhook
 * mints. Stricter than `looksLikeCredential`, so only text about to be published is held to it.
 */
export function containsRandomToken(text: string): boolean {
  return [...text.matchAll(BARE_TOKEN)].some((match) => random(match[0]));
}
