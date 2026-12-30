export interface OwnerSenderAddress {
  email: string;
  confirmedAt: string | null;
}

/** Normalizes an email address for case-insensitive comparison. */
export function normalizeEmailAddress(email: string): string {
  return email.trim().toLowerCase();
}

/** Extracts the lowercased domain part of an email address, or null if malformed. */
export function emailDomain(email: string): string | null {
  const normalized = normalizeEmailAddress(email);
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return null;
  if (normalized.includes(" ") || normalized.indexOf("@") !== at) return null;
  return normalized.slice(at + 1);
}

/**
 * Checks whether a DKIM signing domain matches the `From` sender domain
 * (exact match only; prevents forged secondary sender claims).
 */
export function verifySenderDkimDomain(senderEmail: string, dkimDomain: string | null): boolean {
  const fromDomain = emailDomain(senderEmail);
  const signed = dkimDomain?.trim().toLowerCase().replace(/\.$/, "") || null;
  if (!fromDomain || !signed) return false;
  return fromDomain === signed;
}

/**
 * Returns true when `senderEmail` matches the account's primary email or any
 * confirmed secondary sender address. Unconfirmed addresses are never accepted.
 */
export function isConfirmedOwnerSender(
  senderEmail: string,
  accountEmail: string,
  secondaryAddresses: readonly OwnerSenderAddress[],
): boolean {
  const normalized = normalizeEmailAddress(senderEmail);
  if (!emailDomain(normalized)) return false;
  if (normalized === normalizeEmailAddress(accountEmail)) return true;
  return secondaryAddresses.some(
    (entry) => entry.confirmedAt !== null && normalizeEmailAddress(entry.email) === normalized,
  );
}

/** Returns a new list with `email` marked confirmed, leaving other entries untouched. */
export function confirmSenderAddress(
  addresses: readonly OwnerSenderAddress[],
  email: string,
  confirmedAt: string,
): OwnerSenderAddress[] {
  const normalized = normalizeEmailAddress(email);
  return addresses.map((entry) =>
    normalizeEmailAddress(entry.email) === normalized ? { ...entry, confirmedAt } : entry,
  );
}

/** Removes a secondary sender address by email (case-insensitive). */
export function removeSenderAddress(
  addresses: readonly OwnerSenderAddress[],
  email: string,
): OwnerSenderAddress[] {
  const normalized = normalizeEmailAddress(email);
  return addresses.filter((entry) => normalizeEmailAddress(entry.email) !== normalized);
}
