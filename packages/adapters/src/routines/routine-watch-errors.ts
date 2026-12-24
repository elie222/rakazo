import type { RoutineWatch } from "@rakazo/contracts";
import { isAbandonedRequest } from "@rakazo/core";
import { isEgressRefused } from "../network/network-address.js";

/** The checks that read from a server rather than the computer, as a failure message names them. */
export const REMOTE_CHECKS: Partial<Record<RoutineWatch["kind"], string>> = {
  http: "HTTPS",
  mcp: "MCP event",
  restock: "restock",
  webpage: "web page",
};

/** Thrown when a check cannot be completed; the routine is paused and the bot says why. */
export class RoutineWatchError extends Error {}

/** Thrown when a check cannot run yet for a passing reason; it is retried shortly, not paused. */
export class RoutineWatchRetry extends Error {}

/**
 * Thrown when an integration could not be read. Nothing tells a passing outage from a fault the
 * user has to fix, so the routine pauses only when its next check fails too.
 */
export class RoutineWatchToolFailure extends RoutineWatchError {}

const HTTP_FAILURE_CODES: Record<string, string> = {
  ENOTFOUND: "dns",
  EAI_AGAIN: "dns",
  ECONNREFUSED: "connection",
  ECONNRESET: "connection",
  EHOSTUNREACH: "connection",
  ENETUNREACH: "connection",
  ETIMEDOUT: "timeout",
  UND_ERR_CONNECT_TIMEOUT: "timeout",
  UND_ERR_HEADERS_TIMEOUT: "timeout",
  UND_ERR_BODY_TIMEOUT: "timeout",
  CERT_HAS_EXPIRED: "tls",
  ERR_TLS_CERT_ALTNAME_INVALID: "tls",
  DEPTH_ZERO_SELF_SIGNED_CERT: "tls",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "tls",
};

/** Only fixed categories leave this boundary: error names, codes, and messages may contain secrets. */
export function httpFailureKind(error: unknown): string {
  if (isEgressRefused(error)) return "destination_refused";
  if (isAbandonedRequest(error)) return "timeout";
  let current = error;
  for (let depth = 0; current !== null && typeof current === "object" && depth < 4; depth += 1) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && Object.hasOwn(HTTP_FAILURE_CODES, code))
      return HTTP_FAILURE_CODES[code]!;
    current = cause;
  }
  return "transport";
}
