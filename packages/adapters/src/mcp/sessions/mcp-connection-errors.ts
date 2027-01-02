import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  OAuthError,
  ServerError,
  TemporarilyUnavailableError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";
import { isDatabaseUnavailable } from "@rakazo/db";
import { needsMcpOAuthClient } from "../mcp-server-health.js";
import type { McpSession } from "../mcp-transport.js";
import {
  McpOAuthStoreError,
  McpOAuthUnsupportedAuthError,
  McpReauthorizationRequiredError,
} from "../oauth/mcp-oauth-errors.js";
import { ConnectorRedirectError } from "../remote-mcp.js";

/** A tool's server could not be listed. The message can quote what the server answered. */
export class McpServerUnavailableError extends Error {}

export class McpSecretChangedError extends Error {
  /** `missing`: the server's current secret record could not be read, which a retry rarely fixes. */
  constructor(readonly missing = false) {
    super("Secret changed during MCP connection; retry");
  }
}

/** A server that did not list its tools within the discovery deadline. */
export class McpDiscoveryTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`did not list its tools within ${Math.round(timeoutMs / 1000)}s`);
    this.name = "McpDiscoveryTimeoutError";
  }
}

/**
 * A failure the user resolves rather than a bug: `reconnect` needs new credentials or
 * config (each of which bumps the server's revision), including a host name that no
 * longer resolves, such as an expired tunnel; `unreachable` a host that is down. Both are
 * logged as warnings, so they stay out of error reporting.
 */
type ExpectedFailure = "reconnect" | "unreachable";
const UNREACHABLE_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function expectedFailure(error: unknown, depth = 0): ExpectedFailure | undefined {
  if (depth > 5 || !(error instanceof Error)) return undefined;
  if (error instanceof McpConnectFailure) return error.expected;
  // The credential changed again after the one reconnect; the next try reads the new one.
  if (
    error instanceof McpDiscoveryTimeoutError ||
    (error instanceof McpSecretChangedError && !error.missing) ||
    (error instanceof McpOAuthStoreError &&
      (error.cause instanceof SecretStoreUnavailableError || isDatabaseUnavailable(error.cause)))
  )
    return "unreachable";
  if (error instanceof McpReauthorizationRequiredError || error instanceof UnauthorizedError)
    return "reconnect";
  if (error instanceof StreamableHTTPError || error instanceof SseError) {
    // A timeout, rate limit or server error is the server's own outage.
    if (error.code === 408 || error.code === 429 || (error.code ?? 0) >= 500) return "unreachable";
    // A 4xx or a non-MCP body (often an HTML page) means the endpoint is not an MCP server.
    if (error.code === -1 || (error.code !== undefined && error.code >= 400 && error.code < 500))
      return "reconnect";
  }
  // On a live session the next connect renews the token, so only wait briefly.
  if (isRejectedTokenError(error)) return "unreachable";
  // JSON-RPC reserves -32000 to -32099 for server errors, such as a proxy's failed upstream.
  if (error instanceof McpError && error.code <= -32000 && error.code >= -32099)
    return "unreachable";
  if (error instanceof ConnectorRedirectError) return "reconnect";
  // The server's own OAuth endpoint failed or is overloaded; it usually recovers by itself.
  if (
    error instanceof ServerError ||
    error instanceof TemporarilyUnavailableError ||
    error instanceof TooManyRequestsError
  )
    return "unreachable";
  // The authorization server refused our client or grant, cannot register a client at all, or
  // takes no client authentication we can perform; none of these is a bug.
  if (
    error instanceof OAuthError ||
    error instanceof McpOAuthUnsupportedAuthError ||
    needsMcpOAuthClient(error)
  )
    return "reconnect";
  const code = (error as { code?: unknown }).code;
  if (code === "ENOTFOUND") return "reconnect";
  if (typeof code === "string" && UNREACHABLE_CODES.has(code)) return "unreachable";
  const inner = error instanceof AggregateError ? error.errors : [error.cause];
  for (const cause of inner) {
    const kind = expectedFailure(cause, depth + 1);
    if (kind) return kind;
  }
  return undefined;
}

/** JSON-RPC codes a server answers with HTTP 200, not 401, for an access token it no longer
 * accepts before its stated expiry, so the SDK never refreshes it (RingCentral: -32302). */
const REJECTED_TOKEN_CODES = new Set([-32302]);

export function isRejectedTokenError(error: unknown): boolean {
  return error instanceof McpError && REJECTED_TOKEN_CODES.has(error.code);
}

/** Whether a failed call left its session usable: the connection is still up and the
 * failure came from the server's own JSON-RPC error or the run's cancellation, not from the
 * transport or a token the server stopped accepting. A server silent for the whole tool
 * timeout is treated as hung and restarted. */
export function keepsMcpSession(
  session: McpSession | undefined,
  error: unknown,
  signal: AbortSignal,
): boolean {
  if (!session?.open) return false;
  if (signal.aborted) return true;
  return (
    error instanceof McpError &&
    error.code !== ErrorCode.RequestTimeout &&
    !isRejectedTokenError(error)
  );
}

/** A redacted connect failure that keeps whether it was expected, which its message loses. */
export class McpConnectFailure extends Error {
  constructor(
    message: string,
    readonly expected: ExpectedFailure | undefined,
  ) {
    super(message);
    this.name = "McpConnectFailure";
  }
}

/** Whether an error message carries a JSON-RPC result, as a gateway that refused a listing sends. */
export function isJsonRpcResultBody(message: string): boolean {
  const start = message.indexOf("{");
  if (start === -1) return false;
  try {
    const parsed: unknown = JSON.parse(message.slice(start));
    return (
      isRecord(parsed) && parsed.jsonrpc === "2.0" && "result" in parsed && !("error" in parsed)
    );
  } catch {
    return false;
  }
}
