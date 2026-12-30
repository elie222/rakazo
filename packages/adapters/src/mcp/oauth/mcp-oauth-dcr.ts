import { isDeepStrictEqual } from "node:util";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthMaterial, OAuthState } from "./mcp-oauth-material.js";

/** Whether a dynamically registered client was registered for a different redirect URI. */
function dcrClientMismatchesRedirect(oauth: OAuthState | undefined, redirectUri: string): boolean {
  const client = oauth?.clientInformation;
  if (!client) return false;
  const registered = "redirect_uris" in client ? client.redirect_uris : undefined;
  if (Array.isArray(registered) && registered.length > 0) {
    return !registered.some((uri) => String(uri) === redirectUri);
  }
  return Boolean(oauth?.redirectUri && oauth.redirectUri !== redirectUri);
}

/**
 * A dynamically registered client belongs to the redirect URI it was registered with. Drops an
 * incompatible one in memory and returns true, so the caller defers writes until completion
 * replaces it.
 */
export function dropIncompatibleDcrClient(material: OAuthMaterial, redirectUri: string): boolean {
  const incompatible =
    !material.oauthClient && dcrClientMismatchesRedirect(material.oauth, redirectUri);
  if (incompatible && material.oauth) {
    delete material.oauth.clientInformation;
    delete material.oauth.codeVerifier;
  }
  return incompatible;
}

/**
 * Keep pre-grant writes deferred during `complete()` when storage holds tokens or a dynamically
 * registered client different from the one this flow uses.
 */
export function shouldDeferPreGrantOnComplete(
  stored: OAuthMaterial,
  sessionClient: OAuthClientInformationMixed | undefined,
): boolean {
  if (stored.oauth?.tokens) return true;
  const storedClient = stored.oauth?.clientInformation;
  if (!storedClient) return false;
  return !isDeepStrictEqual(storedClient, sessionClient);
}
