import type { MessagingCapabilities } from "@rakazo/adapter-kit";

/**
 * Shared baseline capabilities across iMessage/SMS/RCS providers (Sendblue, Linq, Photon).
 * Providers whose adapter supports outbound file uploads extend this with `files: true`.
 */
export const IMESSAGE_BASE_CAPABILITIES = {
  direct: true,
  groups: true,
  receipt: "typing",
} as const satisfies MessagingCapabilities;

/** Normalizes a provider-reported iMessage/SMS/RCS transport label. */
export function imessageTransport(service: unknown): "iMessage" | "SMS" | "RCS" | null {
  return service === "iMessage" || service === "SMS" || service === "RCS" ? service : null;
}

/** Carrier SMS and RCS do not authenticate the sending number; iMessage does. */
export function transportVerifiesSender(transport: string | null): boolean {
  return transport !== "SMS" && transport !== "RCS";
}
