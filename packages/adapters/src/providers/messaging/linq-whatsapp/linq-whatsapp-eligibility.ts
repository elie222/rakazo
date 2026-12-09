/**
 * Meta AI Provider eligibility rules for general-purpose assistants on WhatsApp Business API:
 * permitted only in the European Economic Area (27 EU member states + IS, LI, NO), Brazil (BR),
 * and Türkiye (TR), and only for customers whose `customer_kind` is `phone_number`.
 */
const EEA_MARKETS = [
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IS",
  "IE",
  "IT",
  "LV",
  "LI",
  "LT",
  "LU",
  "MT",
  "NL",
  "NO",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
] as const;

/** Country calling code prefix -> ISO-2 market code for Meta-permitted AI assistant markets. */
const PERMITTED_CALLING_CODES: ReadonlyArray<readonly [prefix: string, market: string]> = [
  // 3-digit codes first so longest-prefix match always wins cleanly.
  ["351", "PT"],
  ["352", "LU"],
  ["353", "IE"],
  ["354", "IS"],
  ["356", "MT"],
  ["357", "CY"],
  ["358", "FI"],
  ["359", "BG"],
  ["370", "LT"],
  ["371", "LV"],
  ["372", "EE"],
  ["385", "HR"],
  ["386", "SI"],
  ["420", "CZ"],
  ["421", "SK"],
  ["423", "LI"],
  // 2-digit codes.
  ["30", "GR"],
  ["31", "NL"],
  ["32", "BE"],
  ["33", "FR"],
  ["34", "ES"],
  ["36", "HU"],
  ["39", "IT"],
  ["40", "RO"],
  ["43", "AT"],
  ["45", "DK"],
  ["46", "SE"],
  ["47", "NO"],
  ["48", "PL"],
  ["49", "DE"],
  ["55", "BR"],
  ["90", "TR"],
];

const PERMITTED_MARKETS = new Set<string>([...EEA_MARKETS, "BR", "TR"]);
const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const DIGITS_PHONE_PATTERN = /^[1-9]\d{6,14}$/;

/** Strict E.164 normalization (`+<digits>`) for our sending WhatsApp business line. */
export function normalizeWhatsAppE164(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("+")) return null;
  const compact = `+${trimmed.slice(1).replace(/[\s().-]/g, "")}`;
  return E164_PATTERN.test(compact) ? compact : null;
}

/**
 * Normalizes a WhatsApp `phone_number` customer value (`33612345678` or `+33 6 12 34 56 78`) into
 * canonical digits-only form (`^[1-9]\d{6,14}$`), returning null for usernames or invalid strings.
 */
export function normalizeWhatsAppPhoneDigits(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withoutPlus = trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const digits = withoutPlus.replace(/[\s().-]/g, "");
  return DIGITS_PHONE_PATTERN.test(digits) ? digits : null;
}

/**
 * Parses configured `allowedMarkets` (comma-separated string or array) into canonical ISO-2 codes.
 * Supports the `"EEA"` shorthand plus `"BR"`, `"TR"`, and individual EEA ISO-2 codes, rejecting
 * any market outside Meta's permitted AI assistant markets.
 */
export function parseWhatsAppAllowedMarkets(input: string | readonly string[]): string[] {
  const rawTokens = typeof input === "string" ? input.split(/[\s,]+/) : input;
  const result = new Set<string>();
  for (const raw of rawTokens) {
    const token = raw.trim().toUpperCase();
    if (!token) continue;
    if (token === "EEA") {
      for (const market of EEA_MARKETS) result.add(market);
      continue;
    }
    if (!PERMITTED_MARKETS.has(token)) {
      throw new Error(
        `WhatsApp market "${token}" is not eligible for general-purpose AI assistants (permitted: EEA, BR, TR)`,
      );
    }
    result.add(token);
  }
  if (result.size === 0) {
    throw new Error("At least one permitted WhatsApp market (EEA, BR, or TR) must be configured");
  }
  return [...result].sort();
}

/** Parses optional pilot `allowedRecipients` (E.164 or digits-only) into canonical digits-only values. */
export function parseWhatsAppAllowedRecipients(
  input: string | readonly string[] | undefined,
): string[] {
  if (!input) return [];
  const rawTokens = typeof input === "string" ? input.split(/[\s,]+/) : input;
  const result = new Set<string>();
  for (const raw of rawTokens) {
    const token = raw.trim();
    if (!token) continue;
    const digits = normalizeWhatsAppPhoneDigits(token);
    if (!digits) {
      throw new Error(`Invalid WhatsApp allowed recipient phone number: "${token}"`);
    }
    result.add(digits);
  }
  return [...result].sort();
}

/** Infers the Meta-permitted ISO-2 market from a normalized phone number, or null if ineligible. */
export function inferPermittedWhatsAppMarket(customer: string): string | null {
  const digits = normalizeWhatsAppPhoneDigits(customer);
  if (!digits) return null;
  // Vatican City shares Italy's +39 calling code under +39 06 698 and is outside the EEA.
  if (digits.startsWith("3906698")) return null;
  for (const [prefix, market] of PERMITTED_CALLING_CODES) {
    if (digits.startsWith(prefix)) return market;
  }
  return null;
}

/**
 * Enforces Stage 2 Meta AI Provider eligibility on both inbound webhooks and outbound sends/retries:
 * 1. `customerKind` MUST be `"phone_number"` (blocks `username_identifier` and unknown kinds).
 * 2. Phone calling code MUST belong to a Meta-permitted market enabled in `allowedMarkets`.
 * 3. When pilot `allowedRecipients` is non-empty, the recipient MUST be explicitly listed.
 */
export function isWhatsAppRecipientEligible(input: {
  customer: string;
  customerKind: string | null | undefined;
  allowedMarkets: ReadonlySet<string>;
  allowedRecipients?: ReadonlySet<string> | undefined;
}): boolean {
  if (input.customerKind !== "phone_number") return false;
  const digits = normalizeWhatsAppPhoneDigits(input.customer);
  if (!digits) return false;
  const market = inferPermittedWhatsAppMarket(digits);
  if (!market || !input.allowedMarkets.has(market)) return false;
  if (input.allowedRecipients !== undefined) {
    return input.allowedRecipients.has(digits);
  }
  return true;
}
