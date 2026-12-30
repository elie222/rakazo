/**
 * Determine whether an external group chat roster is trusted.
 * Fails closed: requires a known, non-empty roster where every current member
 * is linked to the owner's own account.
 */
export function isTrustedGroupRoster(input: {
  rosterKnown: boolean;
  ownerAccountId: string;
  memberAccountIds: readonly (string | null | undefined)[];
}): boolean {
  if (!input.rosterKnown) return false;
  const owner = input.ownerAccountId.trim();
  if (!owner || input.memberAccountIds.length === 0) return false;
  return input.memberAccountIds.every((id) => typeof id === "string" && id.trim() === owner);
}

/**
 * Decide whether to hold back mirroring a reply to a group chat after a card was answered.
 * Untrusted groups hold replies for any answered card; trusted groups hold only when
 * something private was typed into a card (button taps such as Allow pass through).
 */
export function shouldHoldGroupReplyForCard(input: {
  trustedGroup: boolean;
  cardAnswered: boolean;
  typedAnswer: boolean;
}): boolean {
  if (!input.cardAnswered) return false;
  if (!input.trustedGroup) return true;
  return input.typedAnswer;
}
