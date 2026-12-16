import { newClientId } from "../primitives/client-id.js";

/**
 * clientNonce prefix for messages a client sends from a live voice call. The
 * nonce is the only channel that carries the call's identity: the server reads
 * it to answer in spoken sentences, and clients group one call's exchange into
 * a single transcript card.
 */
export const CALL_CLIENT_NONCE_PREFIX = "call:";

export function callClientNonce(callId: string): string {
  if (callId.includes(":")) throw new Error(`callId must not contain ":": ${callId}`);
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:${newClientId()}`;
}

const REALTIME_HANDOFF_MARK = "live-handoff:";

/** A call message the realtime call model chose to send, not the caller's own words. */
export function realtimeHandoffClientNonce(callId: string, delegationKey = newClientId()): string {
  return `${REALTIME_HANDOFF_MARK}${callId}:${delegationKey}`;
}

export function realtimeHandoffCallId(nonce?: string | null) {
  if (!nonce?.startsWith(REALTIME_HANDOFF_MARK)) return undefined;
  return nonce.slice(REALTIME_HANDOFF_MARK.length, nonce.lastIndexOf(":")) || undefined;
}

export function isRealtimeHandoffClientNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(realtimeHandoffCallId(clientNonce));
}

export function isCallClientNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(clientNonce?.startsWith(CALL_CLIENT_NONCE_PREFIX));
}

export function callIdFromClientNonce(clientNonce: string | null | undefined): string | undefined {
  if (!clientNonce || !isCallClientNonce(clientNonce)) return undefined;
  const rest = clientNonce.slice(CALL_CLIENT_NONCE_PREFIX.length);
  const suffixAt = rest.lastIndexOf(":");
  return suffixAt === -1 ? undefined : rest.slice(0, suffixAt) || undefined;
}
