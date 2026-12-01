import * as z from "zod";

/** Which app starts an MCP sign-in: the mobile app, or a browser when omitted. */
export const McpOAuthClientKindSchema = z.literal("mobile").optional();
export type McpOAuthClientKind = z.infer<typeof McpOAuthClientKindSchema>;

/** The app can read the code from a loopback redirect itself, as the desktop app's sign-in
 * window does, so a server that registers only loopback redirects can still be signed in to. */
export const McpCapturesLoopbackSchema = z.boolean().optional();

/**
 * The client forwards RFC 9207 `iss` from the OAuth callback to `mcp.oauth.complete`
 * (browsers, updated desktop shells, and updated mobile builds). Older desktop shells
 * and older installed mobile builds omit this flag so sign-in keeps working during
 * rolling upgrades; whenever `iss` is sent anyway it is still validated strictly.
 */
export const McpSupportsIssuerCallbackSchema = z.boolean().optional();

/** The deep link the web callback hands a mobile app's MCP sign-in back to. */
export const MOBILE_MCP_OAUTH_CALLBACK_URL = "rakazo://mcp-oauth";
/** Starts the state of a sign-in the mobile app began, so the web callback hands it back. */
export const MOBILE_MCP_OAUTH_STATE_PREFIX = "mobile-";

/** Expected RFC 9207 issuer state for an in-flight OAuth authorization attempt. */
export interface McpOAuthCallbackExpectation {
  expectedIssuer?: string;
  issRequired?: boolean;
}

/**
 * Reads the URL-decoded RFC 9207 `iss` parameter without trimming or normalizing it.
 * Duplicate `iss` parameters are rejected per RFC 9207 §2.4.
 */
export function readOAuthCallbackIss(
  params: URLSearchParams,
): { ok: true; iss: string | undefined } | { ok: false } {
  const values = params.getAll("iss");
  if (values.length > 1) return { ok: false };
  return { ok: true, iss: values[0] };
}

/**
 * Verifies a decoded callback `iss` against the expected issuer using exact string equality.
 * Mandatory when `issRequired` is true, and always verified whenever `iss` is present.
 */
export function matchesOAuthCallbackIss(
  iss: string | undefined,
  expectation: McpOAuthCallbackExpectation,
): boolean {
  if (iss !== undefined) {
    return expectation.expectedIssuer !== undefined && iss === expectation.expectedIssuer;
  }
  return expectation.issRequired !== true;
}

/** Parsed, single-valued OAuth authorization response parameters (RFC 6749 + RFC 9207). */
export type ParsedOAuthCallbackParams =
  | {
      kind: "code";
      code: string;
      state: string | undefined;
      iss: string | undefined;
    }
  | {
      kind: "error";
      error: string;
      errorDescription: string | undefined;
      state: string | undefined;
      iss: string | undefined;
    }
  | {
      kind: "empty";
      state: string | undefined;
      iss: string | undefined;
    };

/**
 * Parses OAuth authorization response query parameters with strict RFC 6749 / RFC 9207 checks:
 * - `state`, `code`, `error`, `error_description`, and `iss` each appear at most once.
 * - `state`, `code`, and `error`, when present, contain non-whitespace characters (not trimmed).
 * - `code` is mutually exclusive with `error` and `error_description` (by raw presence).
 * - `error_description` is rejected without `error`.
 */
export function parseOAuthCallbackParams(
  params: URLSearchParams,
): ParsedOAuthCallbackParams | undefined {
  const states = params.getAll("state");
  const codes = params.getAll("code");
  const errors = params.getAll("error");
  const errorDescriptions = params.getAll("error_description");
  const issResult = readOAuthCallbackIss(params);
  if (
    states.length > 1 ||
    codes.length > 1 ||
    errors.length > 1 ||
    errorDescriptions.length > 1 ||
    !issResult.ok
  ) {
    return undefined;
  }
  const hasState = states.length === 1;
  const hasCode = codes.length === 1;
  const hasError = errors.length === 1;
  const hasErrorDescription = errorDescriptions.length === 1;
  const state = states[0];
  if (hasState && !state?.trim()) return undefined;
  if (hasCode && (hasError || hasErrorDescription)) return undefined;
  if (!hasError && hasErrorDescription) return undefined;
  if (hasCode) {
    const code = codes[0];
    if (!code?.trim()) return undefined;
    return { kind: "code", code, state, iss: issResult.iss };
  }
  if (hasError) {
    const error = errors[0];
    if (!error?.trim()) return undefined;
    return {
      kind: "error",
      error,
      errorDescription: errorDescriptions[0],
      state,
      iss: issResult.iss,
    };
  }
  return { kind: "empty", state, iss: issResult.iss };
}

/** Where the web callback sends a sign-in the mobile app started, or null when the browser finishes it. */
export function mobileMcpOAuthReturnUrl(params: URLSearchParams): string | null {
  if (!params.get("state")?.startsWith(MOBILE_MCP_OAUTH_STATE_PREFIX)) return null;
  return `${MOBILE_MCP_OAUTH_CALLBACK_URL}?${params}`;
}
