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
  if (typeof service !== "string") return null;
  switch (service.trim().toLowerCase()) {
    case "imessage":
      return "iMessage";
    case "sms":
    case "mms":
      return "SMS";
    case "rcs":
      return "RCS";
    default:
      return null;
  }
}

/** Only iMessage authenticates the sending number on a multi-transport carrier bridge. */
export function transportVerifiesSender(transport: string | null): boolean {
  return transport === "iMessage";
}
