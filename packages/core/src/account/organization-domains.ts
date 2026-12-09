import { MESSAGING_EMAIL_SUFFIX } from "./signup-policy.js";

/** Email domains one organization may limit its new members to. */
export const MAX_ORGANIZATION_ALLOWED_DOMAINS = 20;

/** Short enough that an address on it fits the invitation limit and is audited whole. */
const MAX_DOMAIN_LENGTH = 200;
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MESSAGING_DOMAIN = MESSAGING_EMAIL_SUFFIX.slice(1);

/**
 * A domain as an organization stores it: lowercase, with at most one leading "@" dropped, or null
 * for anything that is not a plain host name with a dot, such as a wildcard, a URL or a path.
 */
export function normalizeAllowedDomain(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  const domain = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!domain || domain.length > MAX_DOMAIN_LENGTH || domain === MESSAGING_DOMAIN) return null;
  return DOMAIN.test(domain) ? domain : null;
}

/**
 * Whether an address may join under an allowlist: any address when the list is empty, else only
 * one whose whole domain is listed, so a subdomain or a look-alike suffix never matches.
 */
export function emailMatchesAllowedDomains(
  email: string,
  allowedDomains: readonly string[],
): boolean {
  if (allowedDomains.length === 0) return true;
  const parts = email.trim().toLowerCase().split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  return allowedDomains.includes(parts[1]);
}
