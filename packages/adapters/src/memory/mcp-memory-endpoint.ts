import { lookup } from "node:dns/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ipVersion,
  isCloudMetadataAddress,
  isLinkLocalAddress,
  isLocalhostOrLoopbackIp,
  isNonPublicAddress,
} from "@rakazo/contracts";
import { cancelResponseBody, deadlineSignal } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { Agent } from "undici";
import { redactConnectorPayload } from "../integrations/connector-safety.js";
import { createMcpClient } from "../mcp/mcp-output-schema.js";
import { limitMcpResponseBody } from "../mcp/mcp-response-limit.js";
import type { RemoteTransportDependencies, SafeRemoteFetch } from "../mcp/remote-mcp.js";
import { createSafeRemoteFetch } from "../mcp/remote-mcp.js";
import { releaseTransportWithBody } from "../network/local-service-endpoint.js";
import type { ResolvedAddress, ResolveHostname } from "../network/network-address.js";
import { createAddressCheckedLookup } from "../network/network-address.js";
import { fetchPairedWithDispatcher } from "../network/undici-fetch.js";
import { isBlockedHostname } from "../web/web-ssrf.js";

export const SERENITY_TIMEOUT_MS = 15_000;
const SERENITY_TERMINATE_TIMEOUT_MS = 2_000;

export type SerenityNetworkDependencies = RemoteTransportDependencies;

export interface SerenityConnectionConfig {
  endpoint: string;
  token: string;
  /** Set when prepare classifies the endpoint as private LAN/DNS. */
  endpointTrust?: "private" | "public";
}

/** Endpoints are route prefixes: no credentials, query, or fragment. There is no default URL. */
export function parseSerenityEndpoint(endpoint: string): URL {
  if (!endpoint.trim()) throw new Error("Serenity endpoint is required.");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("Serenity endpoint must be a valid HTTP(S) URL.");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new Error(
      "Serenity endpoint must use HTTP(S) without credentials, a query, or a fragment.",
    );
  }
  return url;
}

export function normalizeSerenityEndpoint(endpoint: string): string {
  return normalizeSerenityEndpointUrl(endpoint).href.replace(/\/+$/, "");
}

function normalizeSerenityEndpointUrl(endpoint: string): URL {
  const url = parseSerenityEndpoint(endpoint);
  assertAllowedSerenityEndpoint(url);
  const path = url.pathname.replace(/\/+$/, "") || "";
  url.pathname = path.endsWith("/mcp") ? path : `${path}/mcp`;
  return url;
}

function hostnameOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/** Loopback, RFC1918/ULA literals, or HTTP need deployment-owner authorization. */
export function serenityEndpointRequiresPrivateEndpoint(endpoint: string): boolean {
  const url = parseSerenityEndpoint(endpoint);
  const host = hostnameOf(url);
  if (isLocalhostOrLoopbackIp(host) || isBlockedHostname(host)) return true;
  if (ipVersion(host) !== 0) return isNonPublicAddress(host);
  // Unresolved public-looking hostnames may still be LAN DNS over HTTP.
  return url.protocol === "http:";
}

/**
 * Classifies endpoint trust for fetch + owner gating. Public-looking HTTPS names
 * that resolve only to private addresses are treated as private LAN endpoints.
 */
export async function classifySerenityEndpointTrust(
  endpoint: string,
  resolveHostname?: ResolveHostname,
): Promise<"private" | "public"> {
  const url = parseSerenityEndpoint(endpoint);
  if (serenityEndpointRequiresPrivateEndpoint(url.href)) return "private";
  const host = hostnameOf(url);
  const resolve =
    resolveHostname ?? ((hostname: string) => lookup(hostname, { all: true, verbatim: true }));
  const addresses = await resolve(host);
  if (addresses.length === 0) {
    throw new Error("Serenity endpoint did not resolve to an address.");
  }
  if (addresses.some((entry) => isCloudMetadataAddress(entry.address))) {
    throw new Error("Serenity endpoint targets a blocked address.");
  }
  if (addresses.some((entry) => isNonPublicAddress(entry.address))) return "private";
  return "public";
}

/** Cloud metadata and link-local never serve a memory provider, even when private hosts are allowed. */
function isBlockedLiteral(host: string): boolean {
  return isCloudMetadataAddress(host) || (ipVersion(host) !== 0 && isLinkLocalAddress(host));
}

function assertAllowedSerenityEndpoint(url: URL): void {
  const host = hostnameOf(url);
  if (isBlockedLiteral(host)) {
    throw new Error("Serenity endpoint targets a blocked address.");
  }
  if (url.protocol === "http:") {
    // Bearer tokens stay on the wire; only loopback may use cleartext HTTP.
    if (!isLocalhostOrLoopbackIp(host)) {
      throw new Error(
        "Serenity HTTP endpoints are limited to loopback (localhost / 127.0.0.1 / ::1); use HTTPS for LAN or public hosts.",
      );
    }
    return;
  }
}

export function mcpTextPayload(result: unknown): unknown {
  if (!result || typeof result !== "object") return undefined;
  const row = result as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
  };
  if (row.structuredContent && typeof row.structuredContent === "object") {
    return row.structuredContent;
  }
  const content = row.content;
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const entry = part as { type?: unknown; text?: unknown };
    if (entry.type === "text" && typeof entry.text === "string") {
      try {
        return JSON.parse(entry.text) as unknown;
      } catch {
        return entry.text;
      }
    }
  }
  return undefined;
}

export function toolCallIsError(result: unknown): boolean {
  return Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError);
}

/** Surface hosted gateway rate limits plainly instead of as an opaque transport error. */
function assertNotRateLimited(response: Response): Response {
  if (response.status !== 429) return response;
  cancelResponseBody(response);
  const retryAfter = response.headers.get("retry-after")?.trim();
  // Retry-After is either delta-seconds or an HTTP date.
  const when = !retryAfter ? null : /^\d+$/.test(retryAfter) ? `${retryAfter}s` : retryAfter;
  throw new Error(
    when
      ? `Serenity rate limit reached; retry after ${when}.`
      : "Serenity rate limit reached; retry shortly.",
  );
}

/**
 * Owner-gated private endpoints: IP literals use plain fetch; hostnames pin DNS
 * to private non-metadata addresses so persisted endpointTrust cannot rebind to
 * IMDS. Public HTTPS uses createSafeRemoteFetch (public-only pin).
 */
function serenityFetchPath(
  config: SerenityConnectionConfig,
  url: URL,
): "private-literal" | "private-dns" | "public" {
  if (config.endpointTrust === "private" || serenityEndpointRequiresPrivateEndpoint(url.href)) {
    return ipVersion(hostnameOf(url)) !== 0 ? "private-literal" : "private-dns";
  }
  return "public";
}

function defaultResolveHostname(): ResolveHostname {
  return (hostname: string) => lookup(hostname, { all: true, verbatim: true });
}

function assertPrivateLanAddresses(addresses: ResolvedAddress[]): void {
  if (addresses.length === 0) {
    throw new Error("Serenity endpoint did not resolve to an address.");
  }
  if (addresses.some((entry) => isBlockedLiteral(entry.address))) {
    throw new Error("Serenity endpoint targets a blocked address.");
  }
  if (addresses.some((entry) => !isNonPublicAddress(entry.address))) {
    throw new Error("Serenity endpoint no longer resolves to a private address.");
  }
}

/**
 * Pin owner-gated hostname fetches to one private LAN answer set for the request.
 * Resolve once, then reuse those addresses in the dispatcher lookup so a second DNS
 * answer cannot redirect the bearer token to a different internal host.
 */
export function createSerenityPrivateLanFetch(
  baseFetch?: typeof globalThis.fetch,
  resolve: ResolveHostname = defaultResolveHostname(),
): SafeRemoteFetch {
  const transport = fetchPairedWithDispatcher(baseFetch);
  // Dispatchers whose reply is still being read; `close` destroys any left unread.
  const open = new Set<Agent>();
  let closed = false;
  const privateFetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new Error("Serenity fetch requires a URL, not a Request");
    }
    const url = new URL(String(input));
    const pinned = await resolve(hostnameOf(url));
    assertPrivateLanAddresses(pinned);
    // A lookup still running when the session ended must not open a connection nothing closes.
    if (closed) throw new Error("The Serenity connection is closed.");
    const dispatcher = new Agent({
      connect: {
        lookup: createAddressCheckedLookup(async () => pinned, assertPrivateLanAddresses),
      },
    });
    open.add(dispatcher);
    const close = async () => {
      open.delete(dispatcher);
      await bestEffort("Close Serenity connection", dispatcher.close());
    };
    try {
      const response = await transport(url, {
        ...init,
        redirect: "manual",
        dispatcher,
      } as RequestInit & { dispatcher: Agent });
      if (response.status >= 300 && response.status < 400) {
        cancelResponseBody(response);
        throw new Error("Serenity MCP redirects are not permitted; configure the final URL.");
      }
      if (response.status !== 429) return releaseTransportWithBody(response, close);
      // Only the status of a rate limit is read, so its body is dropped here.
      cancelResponseBody(response);
      await close();
      return response;
    } catch (error) {
      await close();
      throw new Error(
        `Could not reach ${url.host}${error instanceof Error ? `: ${error.message}` : ""}`,
        { cause: error },
      );
    }
  };
  const result = privateFetch as SafeRemoteFetch;
  result.close = async () => {
    closed = true;
    const unread = [...open];
    open.clear();
    await Promise.all(
      unread.map((dispatcher) => bestEffort("Close Serenity connection", dispatcher.destroy())),
    );
  };
  return result;
}

/** One MCP session against a streamable-HTTP endpoint. An empty token sends no Authorization header. */
export async function withSerenityClient<T>(
  config: SerenityConnectionConfig,
  signal: AbortSignal | undefined,
  run: (client: Client, signal: AbortSignal) => Promise<T>,
  network: SerenityNetworkDependencies = {},
): Promise<T> {
  const url = normalizeSerenityEndpointUrl(config.endpoint);
  const requestSignal = deadlineSignal(SERENITY_TIMEOUT_MS, signal);
  const path = serenityFetchPath(config, url);
  const resolve = network.resolveHostname ?? defaultResolveHostname();
  const pinnedFetch: SafeRemoteFetch | null =
    path === "public"
      ? createSafeRemoteFetch(network.fetch, network.resolveHostname)
      : path === "private-dns"
        ? createSerenityPrivateLanFetch(network.fetch, resolve)
        : null;
  const localFetch = network.fetch ?? globalThis.fetch;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: {
        ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
        Accept: "application/json, text/event-stream",
      },
      redirect: "manual",
      signal: requestSignal,
    },
    fetch: async (input, init) => {
      if (pinnedFetch) {
        return limitMcpResponseBody(
          assertNotRateLimited(await pinnedFetch(input, init)),
          init?.headers,
        );
      }
      const response = await localFetch(input, { ...init, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        cancelResponseBody(response);
        throw new Error("Serenity MCP redirects are not permitted; configure the final URL.");
      }
      return limitMcpResponseBody(assertNotRateLimited(response), init?.headers);
    },
  });
  const client = createMcpClient({ name: "rakazo", version: "0.1.0" }, { capabilities: {} });
  try {
    await client.connect(transport, { signal: requestSignal, timeout: SERENITY_TIMEOUT_MS });
    // A server or proxy may echo the bearer token it received; never hand it to the model.
    return redactConnectorPayload(
      await run(client, requestSignal),
      config.token ? [config.token] : [],
    ) as T;
  } finally {
    // Each verb opens its own MCP session; end it server-side instead of leaving it to expire.
    // The SDK's DELETE ignores our request signal, so bound it before closing.
    if (transport.sessionId) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        transport.terminateSession().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SERENITY_TERMINATE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    await client.close().catch(() => undefined);
    await pinnedFetch?.close().catch(() => undefined);
  }
}

/** Thrown when prepare would probe a private endpoint without operator authorization. */
export class MemoryProviderPrivateEndpointRequiredError extends Error {
  readonly code = "PRIVATE_ENDPOINT_REQUIRED" as const;
  constructor(message = "This memory provider endpoint requires operator authorization.") {
    super(message);
    this.name = "MemoryProviderPrivateEndpointRequiredError";
  }
}

export function requiredValue(values: Record<string, string>, key: string): string {
  const value = values[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}

export function serenityRequiresPrivateEndpoint(settings: Record<string, string>): boolean {
  if (settings.endpointTrust === "private") return true;
  const endpoint = settings.endpoint?.trim();
  if (!endpoint) return false;
  try {
    return serenityEndpointRequiresPrivateEndpoint(normalizeSerenityEndpoint(endpoint));
  } catch {
    return false;
  }
}

/**
 * DNS/trust classification without probing. Callers must enforce operator
 * authorization on the result before any credentialed Serenity request.
 */
export async function classifySerenityConnectionSettings(
  settings: Record<string, string>,
  network?: SerenityNetworkDependencies,
): Promise<Record<string, string>> {
  const endpoint = normalizeSerenityEndpoint(requiredValue(settings, "endpoint"));
  parseSerenityEndpoint(endpoint);
  const endpointTrust = await classifySerenityEndpointTrust(endpoint, network?.resolveHostname);
  const classified: Record<string, string> = { ...settings, endpoint };
  if (endpointTrust === "private") classified.endpointTrust = "private";
  else delete classified.endpointTrust;
  return classified;
}
