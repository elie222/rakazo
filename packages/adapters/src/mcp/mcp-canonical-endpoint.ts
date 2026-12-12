import { cancelResponseBody } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { RemoteTransportDependencies } from "./remote-mcp.js";
import { assertNoMcpEndpointCredential, createSafeRemoteFetch } from "./remote-mcp.js";

const CANONICAL_PROBE_TIMEOUT_MS = 2_500;

function stripTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

/**
 * Best-effort canonicalization of an MCP endpoint on save (e.g. `https://cubic.dev/api/mcp` ->
 * `https://www.cubic.dev/api/mcp` or `/mcp` -> `/mcp/`). Only follows same-origin or HTTPS
 * apex <-> www redirects that preserve the path (modulo trailing slash) and query string, so
 * auth/login bounces are never saved as the endpoint. Returns the last valid URL on any error.
 */
export async function resolveCanonicalMcpEndpoint(
  endpoint: string,
  options: RemoteTransportDependencies & {
    allowPrivateEndpoint?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<string> {
  let canonical = endpoint;
  const safeFetch = createSafeRemoteFetch(options.fetch, options.resolveHostname, {
    allowPrivateEndpoint: options.allowPrivateEndpoint,
    allowSafeRedirects: {
      validateTarget: (nextUrl, currentUrl) => {
        const samePath =
          stripTrailingSlash(nextUrl.pathname) === stripTrailingSlash(currentUrl.pathname) &&
          nextUrl.search === currentUrl.search;
        if (!samePath) throw new Error("Non-canonical MCP redirect");
        assertNoMcpEndpointCredential(nextUrl.href);
        canonical = nextUrl.href;
      },
    },
  });
  try {
    const response = await safeFetch(endpoint, {
      method: "HEAD",
      signal: AbortSignal.timeout(options.timeoutMs ?? CANONICAL_PROBE_TIMEOUT_MS),
    });
    cancelResponseBody(response);
    return canonical;
  } catch {
    return endpoint;
  } finally {
    await bestEffort("close canonical MCP probe fetch", safeFetch.close());
  }
}
