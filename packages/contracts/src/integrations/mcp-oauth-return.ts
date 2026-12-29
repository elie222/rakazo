import * as z from "zod";
import { MCP_OAUTH_RESOURCE_REFUSED } from "./connector-errors.js";

/** Which native app starts an MCP sign-in. Omitted for a browser. */
export const McpOAuthClientKindSchema = z.enum(["mobile", "exact", "desktop"]).optional();
type McpOAuthClientKind = z.infer<typeof McpOAuthClientKindSchema>;

/** The app can read the code from a loopback redirect itself, as the desktop app's sign-in
 * window does, so a server that registers only loopback redirects can still be signed in to. */
export const McpCapturesLoopbackSchema = z.boolean().optional();

export const MOBILE_MCP_OAUTH_CALLBACK_URL = "rakazo://mcp-oauth";
export const MOBILE_MCP_OAUTH_STATE_PREFIX = "mobile-";
export const DESKTOP_MCP_OAUTH_STATE_PREFIX = "desktop-";
const EXACT_MCP_OAUTH_CALLBACK_URL = "rakazo-exact://mcp-oauth";
const EXACT_MCP_OAUTH_STATE_PREFIX = "exact-";

const appReturns = {
  mobile: { prefix: MOBILE_MCP_OAUTH_STATE_PREFIX, url: MOBILE_MCP_OAUTH_CALLBACK_URL },
  desktop: { prefix: DESKTOP_MCP_OAUTH_STATE_PREFIX, url: MOBILE_MCP_OAUTH_CALLBACK_URL },
  exact: { prefix: EXACT_MCP_OAUTH_STATE_PREFIX, url: EXACT_MCP_OAUTH_CALLBACK_URL },
};

export function mcpOAuthStatePrefix(client: McpOAuthClientKind): string {
  return client ? appReturns[client].prefix : "";
}

/** The registered web callback hands native sign-ins to the app that started them. */
export function mcpOAuthAppReturnUrl(params: URLSearchParams): string | null {
  const state = params.get("state");
  const target = Object.values(appReturns).find(({ prefix }) => state?.startsWith(prefix));
  return target ? `${target.url}?${params}` : null;
}

/**
 * The stable code for an error the authorization server sent to the callback instead of a code.
 * `invalid_target` can also mean `resource` was missing, so the sign-in link must have named one.
 */
export function mcpOAuthRefusalCode(
  error: string | null | undefined,
  authorizationUrl: string,
): string | undefined {
  return error === "invalid_target" && new URL(authorizationUrl).searchParams.has("resource")
    ? MCP_OAUTH_RESOURCE_REFUSED
    : undefined;
}
