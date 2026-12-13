import { ConnectionSetupError } from "../integrations/connection-setup-error.js";

export const MODEL_KEY_REJECTED_ERROR = "API key was rejected by the provider.";
export const GOOGLE_KEY_AUTHENTICATION_ERROR =
  "Google API key authentication failed. Copy the full key from Google AI Studio, or create a new key there.";

/** A subscription sign-in whose code ran out before the person finished. */
export const MODEL_SIGN_IN_EXPIRED_ERROR = "This code expired. Start again.";

export const MODEL_KEY_FORMAT_ERROR = "That doesn't look like an API key. Paste only the key.";

/**
 * A key travels in an HTTP header, which only carries visible ASCII. Pasted prose or a
 * non-Latin character would otherwise save fine and then fail every run inside fetch.
 */
export function assertHeaderSafeApiKey(apiKey: string | undefined): void {
  if (apiKey && !/^[\x21-\x7e]+$/.test(apiKey))
    throw new ConnectionSetupError(MODEL_KEY_FORMAT_ERROR);
}

/** Resolve saved provider IDs after the Pi catalog's Azure rename. */
export function canonicalPiProviderId(provider: string): string {
  return provider === "azure-openai-responses" ? "azure" : provider;
}

/** IDs that may already own credentials for this provider in storage. */
export function storedPiProviderIds(provider: string): string[] {
  const canonical = canonicalPiProviderId(provider);
  return canonical === "azure" ? ["azure", "azure-openai-responses"] : [provider];
}
