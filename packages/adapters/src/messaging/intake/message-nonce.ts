/** Marks a chat-app message whose transport cannot prove the sender (SMS, RCS). */
export const UNVERIFIED_SENDER_NONCE_PREFIX = "messaging-unverified:";

/** The user message one inbound chat-app message becomes, so a second delivery of it is a no-op. */
export function messagingMessageClientNonce(
  provider: string,
  handle: string,
  senderUnverified = false,
): string {
  return `${senderUnverified ? UNVERIFIED_SENDER_NONCE_PREFIX : "messaging:"}${provider}:${handle}`;
}

/**
 * Nonces the same message may already be stored under. compat-shim(after v0.46.0): the previous
 * release stored SMS and RCS messages under the plain key, so a provider retry across the
 * deploy must find them there.
 */
export function messagingMessageReplayNonces(
  provider: string,
  handle: string,
  senderUnverified = false,
): string[] {
  return senderUnverified ? [messagingMessageClientNonce(provider, handle)] : [];
}

/** The message came over a transport that cannot prove its sender, so its run is not direct owner chat. */
export function isUnverifiedSenderClientNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(clientNonce?.startsWith(UNVERIFIED_SENDER_NONCE_PREFIX));
}
