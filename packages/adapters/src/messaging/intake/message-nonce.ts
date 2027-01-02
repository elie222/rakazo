/** Marks a chat-app message whose transport cannot prove the sender (SMS, RCS). */
export const UNVERIFIED_SENDER_NONCE_PREFIX = "messaging-unverified:";

const LEGACY_SENDER_NONCE_PREFIX = "messaging:";

/** The user message one inbound chat-app message becomes, so a second delivery of it is a no-op. */
export function messagingMessageClientNonce(
  provider: string,
  handle: string,
  senderUnverified = false,
): string {
  return `${senderUnverified ? UNVERIFIED_SENDER_NONCE_PREFIX : "messaging-verified:"}${provider}:${handle}`;
}

/**
 * compat-shim(after v0.50.0): v0.50.0 still writes the plain key for verified messages.
 * A retry across the deploy must still find them without granting old messages owner access.
 */
export function messagingMessageReplayNonces(
  provider: string,
  handle: string,
  senderUnverified = false,
): string[] {
  return senderUnverified ? [] : [`${LEGACY_SENDER_NONCE_PREFIX}${provider}:${handle}`];
}

export function hasAmbiguousSenderNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(clientNonce?.startsWith(LEGACY_SENDER_NONCE_PREFIX));
}

/** The message came over a transport that cannot prove its sender, so its run is not direct owner chat. */
export function isUnverifiedSenderClientNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(clientNonce?.startsWith(UNVERIFIED_SENDER_NONCE_PREFIX));
}
