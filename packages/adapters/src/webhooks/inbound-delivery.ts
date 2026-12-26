import { createHash } from "node:crypto";

export type InboundSource =
  | "webhook"
  | "github"
  | "messaging"
  | "email"
  | "space_event"
  | "app_trigger";

/** Idempotency key of a messaging wake: one per provider message. */
export function messagingWakeIdempotencyKey(provider: string, handle: string): string {
  return `${provider}:${handle}`;
}

export function inboundDeliveryClientNonce(
  source: InboundSource,
  botId: string,
  idempotencyKey: string,
): string {
  return `${source}:${botId}:${createHash("sha256").update(idempotencyKey).digest("base64url")}`;
}

/**
 * Idempotency key of the routines an event was checked for, always apart from that of the routines
 * it starts at once: neither delivery hides the other, whichever routines exist when it is sent again.
 */
export function describedDeliveryKey(idempotencyKey: string): string {
  return `described\0${idempotencyKey}`;
}

/** Every nonce under which a message routine may have taken a provider's message. */
export function messagingWakeClientNonces(
  botId: string,
  provider: string,
  handle: string,
): string[] {
  const key = messagingWakeIdempotencyKey(provider, handle);
  return [key, describedDeliveryKey(key)].map((each) =>
    inboundDeliveryClientNonce("messaging", botId, each),
  );
}
