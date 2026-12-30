const SENSITIVE_QUERY_PARAM_PATTERN = /(auth|credential|key|password|secret|token)/i;

export interface McpQueryCredential {
  name: string;
  value: string;
}

export interface SplitMcpEndpointResult {
  /** Endpoint URL with sensitive query parameters removed, safe to store and display. */
  endpoint: string;
  /** Extracted query credentials to be stored encrypted instead of in the URL. */
  credentials: McpQueryCredential[];
}

export interface RedactedMcpQueryCredential {
  name: string;
  masked: true;
}

/**
 * Check whether a query parameter name should be stripped from a stored MCP endpoint
 * and moved into encrypted credential storage.
 */
export function isSensitiveMcpQueryParam(name: string): boolean {
  return SENSITIVE_QUERY_PARAM_PATTERN.test(name);
}

/**
 * Split sensitive query parameters out of an MCP endpoint URL while preserving
 * non-sensitive parameters and clearing any URL fragment.
 */
export function splitMcpEndpointQueryCredentials(rawEndpoint: string): SplitMcpEndpointResult {
  const url = new URL(rawEndpoint);
  const credentials: McpQueryCredential[] = [];
  const toDelete: string[] = [];

  for (const [name, value] of url.searchParams.entries()) {
    if (isSensitiveMcpQueryParam(name)) {
      credentials.push({ name, value });
      toDelete.push(name);
    }
  }

  for (const name of new Set(toDelete)) {
    url.searchParams.delete(name);
  }
  url.hash = "";

  return {
    endpoint: url.toString(),
    credentials,
  };
}

/**
 * Re-attach encrypted query credentials to a clean MCP endpoint URL at request time.
 * Throws if any credential has an empty parameter name.
 */
export function attachMcpQueryCredentials(
  cleanEndpoint: string,
  credentials: readonly McpQueryCredential[],
): string {
  const url = new URL(cleanEndpoint);
  for (const credential of credentials) {
    const name = credential.name.trim();
    if (!name) {
      throw new Error("MCP query credential parameter name must not be empty.");
    }
    url.searchParams.set(name, credential.value);
  }
  return url.toString();
}

/**
 * Return UI-safe credential metadata containing parameter names only (never values).
 */
export function redactMcpQueryCredentialNames(
  credentials: readonly McpQueryCredential[],
): RedactedMcpQueryCredential[] {
  const seen = new Set<string>();
  const redacted: RedactedMcpQueryCredential[] = [];
  for (const credential of credentials) {
    if (seen.has(credential.name)) continue;
    seen.add(credential.name);
    redacted.push({ name: credential.name, masked: true });
  }
  return redacted;
}
