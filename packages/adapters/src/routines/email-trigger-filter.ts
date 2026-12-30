export const MAX_SUBJECT_REGEX_LENGTH = 256;

export interface EmailTriggerFilterRule {
  /** Allowed exact email addresses or domain wildcards (`*@example.com` / `@example.com`). Empty matches all. */
  senders?: readonly string[];
  /** Optional subject regex pattern (supports a leading `(?i)` inline flag). */
  subjectRegex?: string | null;
}

export interface EmailTriggerFilterResult {
  matched: boolean;
  captures: string[];
}

/**
 * Parse a comma- or newline-separated sender allowlist into normalized, deduplicated entries.
 */
export function parseSenderAllowlist(raw: string | null | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const normalized = part.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push(normalized);
  }
  return entries;
}

/**
 * Check whether an envelope/header sender matches an allowlist of exact emails
 * or domain wildcards (`*@trusted.com` or `@trusted.com`). Empty list matches all.
 */
export function matchesSenderAllowlist(sender: string, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true;
  const candidate = sender.trim().toLowerCase();
  const atIndex = candidate.lastIndexOf("@");
  const candidateDomain = atIndex > 0 ? candidate.slice(atIndex + 1) : "";

  for (const rawRule of allowlist) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule.startsWith("*@") || rule.startsWith("@")) {
      const domain = rule.startsWith("*@") ? rule.slice(2) : rule.slice(1);
      if (domain && candidateDomain === domain) return true;
    } else if (candidate === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Compile an optional subject regex pattern (supporting a leading `(?i)` flag).
 * Returns null for unset/blank patterns; throws on oversized or invalid regex syntax.
 */
export function compileSubjectRegex(pattern: string | null | undefined): RegExp | null {
  if (!pattern || pattern.trim() === "") return null;
  let source = pattern.trim();
  if (source.length > MAX_SUBJECT_REGEX_LENGTH) {
    throw new Error(`Subject regex must not exceed ${MAX_SUBJECT_REGEX_LENGTH} characters.`);
  }
  let flags = "";
  if (source.startsWith("(?i)")) {
    flags = "i";
    source = source.slice(4);
  }
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new Error(
      `Invalid subject regex: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Evaluate both sender allowlist and optional subject regex for a single email routine.
 */
export function matchesEmailTriggerFilter(
  email: { sender: string; subject: string },
  rule: EmailTriggerFilterRule,
): EmailTriggerFilterResult {
  if (!matchesSenderAllowlist(email.sender, rule.senders ?? [])) {
    return { matched: false, captures: [] };
  }
  const regex = compileSubjectRegex(rule.subjectRegex);
  if (!regex) {
    return { matched: true, captures: [] };
  }
  const match = regex.exec(email.subject);
  if (!match) {
    return { matched: false, captures: [] };
  }
  return {
    matched: true,
    captures: match.slice(1).map((group) => group ?? ""),
  };
}
