import { CLIENT_BUILD_HEADER, formatClientBuild } from "@rakazo/contracts";

/** This bundle's build id (`YYYYMMDDHHMMSS`); empty on the dev server, which turns the handshake off. */
export const CLIENT_BUILD = import.meta.env.RAKAZO_BUILD ?? "";

export const CLIENT_BUILD_HEADERS: Record<string, string> = CLIENT_BUILD
  ? { [CLIENT_BUILD_HEADER]: formatClientBuild("web", CLIENT_BUILD) }
  : {};
