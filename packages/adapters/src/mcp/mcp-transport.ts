import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import type { StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpQueryAuth } from "@rakazo/contracts";
import { isLocalhostOrLoopbackIp, MCP_APP_READ_TIMEOUT_MS } from "@rakazo/contracts";
import { cancelResponseBody } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { Agent } from "undici";
import { combineSignals } from "../integrations/connector-safety.js";
import { dispatcherFetch, isNodeFetch } from "../network/undici-fetch.js";
import { closeMcpResource } from "./mcp-close.js";
import type { ToolCacheState } from "./mcp-discovery-timing.js";
import type { McpCallAsker } from "./mcp-elicitation.js";
import {
  callMcpToolAsking,
  McpElicitationRouter,
  mcpClientCapabilities,
} from "./mcp-elicitation.js";
import { createMcpClient } from "./mcp-output-schema.js";
import type { InstalledMcpBin } from "./mcp-package-installer.js";
import {
  isInstalledMcpBin,
  isNpxCommand,
  isPackageRunnerCommand,
} from "./mcp-package-installer.js";
import { createMcpHttpConnection, DEFAULT_MCP_CLIENT_INFO } from "./mcp-request-mode.js";
import { MCP_REQUEST_VERSION } from "./mcp-request-protocol.js";
import { limitMcpResponseBody } from "./mcp-response-limit.js";
import { mcpEndpointHeaders } from "./mcp-server-headers.js";
import type { OAuthMaterial } from "./oauth/mcp-oauth-material.js";
import { mcpBearerHeader, oauthMaterialSecrets } from "./oauth/mcp-oauth-secrets.js";
import type { RemoteTransportDependencies, SafeRemoteFetch } from "./remote-mcp.js";
import {
  createSafeRemoteFetch,
  listMcpTools,
  MCP_HTTP_TIMEOUTS,
  MCP_TOOL_MAX_TOTAL_MS,
  MCP_TOOL_TIMEOUT_MS,
} from "./remote-mcp.js";

export type McpRemoteTransport = "streamable-http" | "sse";

export interface McpUrlPolicy {
  maxUrlLength?: number;
  /** Permit plain HTTP only on the configured loopback resource's exact origin.
   * Requests only honour it together with `allowPrivateEndpoint`: loopback is private. */
  allowHttpLocalhost?: boolean;
  /** Permit configured credentials on an explicitly local HTTP endpoint. */
  allowLocalHttpCredentials?: boolean;
  /** Permit RFC1918 / Docker-network hosts when the operator enabled the escape. */
  allowPrivateEndpoint?: boolean;
  /** Hosts allowed after redirects (redirects are rejected by default). */
  allowedHosts?: readonly string[];
}

export interface McpHeaderPolicy {
  /** Additional SDK request headers allowed beyond defaults and configured headers. */
  allowedHeaders?: readonly string[];
  queryAuth?: McpQueryAuth | null;
  headers?: Record<string, string>;
}

/** Chat confirmation and normal sessions must use the same transport and credentials. */
export function remoteMcpSettings(
  server: { endpoint: string | null; transport: string },
  material: OAuthMaterial,
  allowPrivateEndpoint: boolean,
) {
  const { endpoint: url, transport } = server;
  if (!url) throw new Error("MCP endpoint is required");
  const endpoint = new URL(url);
  const localHttp = endpoint.protocol === "http:" && isLocalhostOrLoopbackIp(endpoint.hostname);
  return {
    url,
    urlPolicy: {
      allowHttpLocalhost: localHttp,
      allowLocalHttpCredentials: localHttp,
      allowPrivateEndpoint,
    },
    headerPolicy: {
      headers: {
        ...material.headers,
        ...(material.secret ? { Authorization: mcpBearerHeader(material.secret) } : {}),
      },
      queryAuth: material.queryAuth,
    },
    transport: transport === "sse" ? "sse" : "streamable-http",
    allowLegacySse: transport === "sse",
    fallbackToSse: false,
  } satisfies McpRemoteOptions;
}

export interface McpRemoteOptions {
  url: string | URL;
  transport?: McpRemoteTransport;
  urlPolicy?: McpUrlPolicy;
  headerPolicy?: McpHeaderPolicy;
  /** Opt in to the deprecated HTTP+SSE transport. */
  allowLegacySse?: boolean;
  /** Fall back to SSE only after a fresh Streamable HTTP client fails. */
  fallbackToSse?: boolean;
  /**
   * Let the official SDK own re-authentication and request retry. `wrapFetch`
   * lets the provider serve the SDK's token refresh itself.
   */
  authProvider?: OAuthClientProvider & {
    wrapFetch?: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch;
  };
  network?: RemoteTransportDependencies;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface McpStdioOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Exact executable allowlist. Stdio is otherwise disabled. */
  allowedCommands: readonly string[];
  /**
   * Launch this managed package bin instead of `command`, with `args` as the bin's own
   * arguments. The allowlist still applies to `command` (the configured launcher, such as
   * `npx`); only bins issued by `ensureMcpPackage` are accepted here.
   */
  installedBin?: InstalledMcpBin;
  maxBufferSize?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** The process exited or never answered; the message carries the tail of its stderr. */
export class McpStdioLaunchError extends Error {
  constructor(
    cause: unknown,
    readonly stderr: string,
  ) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(stderr ? `${message}\nstderr: ${stderr}` : message, { cause });
    this.name = "McpStdioLaunchError";
  }
}

const STDERR_TAIL_CHARS = 4_096;
/** Terminal colour/cursor sequences (ESC [ ... letter) that npm and friends print. */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

/** Keeps the last few KB a process wrote to stderr, without terminal escapes. */
class StderrTail {
  private text = "";

  push(chunk: Buffer | string): void {
    this.text = (this.text + chunk.toString()).slice(-STDERR_TAIL_CHARS * 2);
  }

  toString(): string {
    return this.text.replace(ANSI_ESCAPE, "").trim().slice(-STDERR_TAIL_CHARS);
  }
}

export interface McpClientOptions {
  name?: string;
  version?: string;
  capabilities?: ConstructorParameters<typeof Client>[1];
  /** Tell the server it may ask the person questions mid-call (form elicitation); a call
   * passes who to ask. */
  elicitation?: boolean;
}

const DEFAULT_HEADERS = ["accept", "content-type", "authorization", "user-agent"];
const RESOURCE_HEADERS = new Set([
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "last-event-id",
]);
const DEFAULT_MAX_URL_LENGTH = 2_048;
/**
 * An authorization URL is opened by the browser, not fetched by the server, and carries
 * every scope the MCP server publishes (PostHog lists over 150, about 3,000 characters).
 * Bound it separately from MCP endpoints, at a size browsers and common web servers accept.
 */
export const MAX_AUTHORIZATION_URL_LENGTH = 8_192;
// A Request owns the abort link for its signal in affected Node versions. Keep
// that owner alive while a fetch/body still retains the signal, without keeping
// completed requests alive once the signal is no longer used.
const requestSignalOwners = new WeakMap<AbortSignal, Request>();

export function mcpRequestSignal(
  input: Request | URL | string,
  init?: RequestInit,
  lifetime?: AbortSignal,
) {
  const request = input instanceof Request ? input : undefined;
  const caller = init?.signal === undefined ? request?.signal : init.signal;
  const forwarded = lifetime ? combineSignals(lifetime, caller ?? undefined) : caller;
  if (request && caller === request.signal && forwarded)
    requestSignalOwners.set(forwarded, request);
  return forwarded;
}

function validateUrl(raw: string | URL, policy: McpUrlPolicy = {}): URL {
  const url = new URL(raw.toString());
  const max = policy.maxUrlLength ?? DEFAULT_MAX_URL_LENGTH;
  if (url.toString().length > max) throw new Error(`MCP URL exceeds ${max} characters`);
  if (url.username || url.password || url.hash)
    throw new Error("MCP URL must not contain credentials or a fragment");
  const local = isLocalhostOrLoopbackIp(url.hostname);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && policy.allowHttpLocalhost === true && local) &&
    !(url.protocol === "http:" && policy.allowPrivateEndpoint === true)
  ) {
    throw new Error("MCP remote URL must use HTTPS");
  }
  if (policy.allowedHosts && !policy.allowedHosts.includes(url.hostname)) {
    throw new Error(`MCP host is not in the allowlist: ${url.hostname}`);
  }
  return url;
}

export function secureFetch(
  resourceUrl: URL,
  urlPolicy: McpUrlPolicy,
  headerPolicy: McpHeaderPolicy = {},
  network: RemoteTransportDependencies = {},
  /** The HTTP client's waits, for a tool call's connection; sign-in keeps the client defaults. */
  responseTimeouts?: typeof MCP_HTTP_TIMEOUTS,
): SafeRemoteFetch {
  // A local hostname is not authorization: the unguarded loopback fetch below
  // needs the deployment-owner private-endpoint escape as well.
  const localOrigin =
    urlPolicy.allowHttpLocalhost === true &&
    urlPolicy.allowPrivateEndpoint === true &&
    resourceUrl.protocol === "http:" &&
    isLocalhostOrLoopbackIp(resourceUrl.hostname)
      ? resourceUrl.origin
      : undefined;
  const query = headerPolicy.queryAuth;
  const allowed = new Set(
    [
      ...DEFAULT_HEADERS,
      ...(headerPolicy.allowedHeaders ?? []),
      ...Object.keys(headerPolicy.headers ?? {}),
    ].map((header) => header.toLowerCase()),
  );
  const configured = Object.entries(headerPolicy.headers ?? {}).filter(([name]) =>
    allowed.has(name.toLowerCase()),
  );
  const configuredValues = new Map(
    configured.map(([name, value]) => [name.toLowerCase(), value] as const),
  );
  const configuredCredentialValues = new Set(configuredValues.values());
  const configuredNames = new Set(configuredValues.keys());
  const localCredentialHeaders = new Set([
    ...configuredNames,
    "authorization",
    "cookie",
    "proxy-authorization",
  ]);
  const safeRemoteFetch = createSafeRemoteFetch(
    network.fetch,
    network.resolveHostname,
    {
      allowPrivateEndpoint: urlPolicy.allowPrivateEndpoint,
      allowSafeRedirects: {
        validateTarget: (nextUrl) => {
          if (query && nextUrl.origin !== resourceUrl.origin)
            throw new Error("Query authentication requires a same-origin redirect");
          if (query) nextUrl.searchParams.set(query.name, query.secret);
          validateUrl(nextUrl, {
            ...urlPolicy,
            allowHttpLocalhost: nextUrl.origin === localOrigin,
          });
        },
      },
    },
    undefined,
    responseTimeouts,
  );
  // The permitted loopback server gets the same waits as remote ones. A fetch someone installed
  // in place of Node's own is theirs to call as it is.
  const localAgent =
    responseTimeouts && !network.fetch ? new Agent({ ...responseTimeouts }) : undefined;
  const localFetch: typeof globalThis.fetch = (url, init) => {
    const base = network.fetch ?? globalThis.fetch;
    return localAgent && isNodeFetch(base)
      ? dispatcherFetch(url, { ...init, dispatcher: localAgent } as RequestInit)
      : base(url, init);
  };
  const request = async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
    const source = new Request(input, init);
    // OAuth challenges and rediscovery can supply new URLs. Only the explicitly
    // configured local resource origin (including port) may bypass remote policy.
    const url = validateUrl(source.url, {
      ...urlPolicy,
      allowHttpLocalhost: new URL(source.url).origin === localOrigin,
    });
    const headers = new Headers();
    for (const [name, value] of source.headers) {
      const normalized = name.toLowerCase();
      if (RESOURCE_HEADERS.has(normalized) || normalized.startsWith("mcp-param-")) {
        if (url.origin !== resourceUrl.origin) continue;
      } else if (!allowed.has(normalized)) continue;
      if (url.origin !== resourceUrl.origin && configuredCredentialValues.has(value)) continue;
      headers.set(name, value);
    }
    const localHttp = url.protocol === "http:" && isLocalhostOrLoopbackIp(url.hostname);
    if (localHttp && urlPolicy.allowLocalHttpCredentials !== true) {
      for (const name of [...headers.keys()]) {
        if (localCredentialHeaders.has(name.toLowerCase())) headers.delete(name);
      }
    }
    if (!localHttp && url.origin === resourceUrl.origin) {
      const perRequest =
        headers.get("mcp-protocol-version") === MCP_REQUEST_VERSION && headers.has("mcp-method");
      for (const [name, value] of configured) {
        // The request decorator owns these headers, including the absence of a session ID.
        if (!perRequest || !RESOURCE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
      }
    }
    // Buffer the body: a re-wrapped Request body is a stream without a replayable
    // source, and undici fails the whole request when a server answers 401 early
    // (the OAuth challenge) instead of draining it.
    const body =
      source.method === "GET" || source.method === "HEAD" ? undefined : await source.arrayBuffer();
    const requestInit = {
      method: source.method,
      headers,
      body,
      redirect: "manual",
      // Request's derived signal can lose its abort link when the temporary
      // Request is collected. Forward the caller's signal for the whole SSE body.
      signal: mcpRequestSignal(input, init),
    } satisfies RequestInit;
    // Keep credentials out of the SDK endpoint, including the SSE message URL.
    if (
      query &&
      url.origin === resourceUrl.origin &&
      (!localHttp || urlPolicy.allowLocalHttpCredentials)
    ) {
      url.searchParams.set(query.name, query.secret);
    }
    const response = localHttp
      ? await localFetch(url, requestInit)
      : await safeRemoteFetch(url, requestInit);
    if (response.status >= 300 && response.status < 400) {
      cancelResponseBody(response);
      throw new Error("MCP redirects are not permitted; configure the final HTTPS URL explicitly");
    }
    return limitMcpResponseBody(response, headers);
  };
  const result = request as SafeRemoteFetch;
  result.close = async () => {
    await Promise.all([safeRemoteFetch.close(), localAgent?.close()]);
  };
  return result;
}

/**
 * Some providers (Brex) advertise OAuth discovery and registration hosts that
 * are not publicly routable, while mirroring the same well-known documents on
 * the MCP endpoint's own origin. When a request to another origin cannot
 * connect, retry the same path on the endpoint origin before giving up.
 */
export function withEndpointOriginFallback(
  endpointOrigin: string,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  // Credentials must not be replayed to a different origin than the one the
  // SDK addressed, so the retry drops auth/session headers.
  const SENSITIVE_RETRY_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);
  const sanitizedInit = (init?: RequestInit): RequestInit | undefined => {
    if (!init?.headers) return init;
    const headers = new Headers(init.headers);
    for (const name of [...headers.keys()]) {
      if (SENSITIVE_RETRY_HEADERS.has(name.toLowerCase())) headers.delete(name);
    }
    return { ...init, headers };
  };
  return async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) return fetchImpl(input, init);
    const url = new URL(String(input));
    if (url.origin === endpointOrigin) return fetchImpl(input, init);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return fetchImpl(input, init);
    try {
      // Cap the first attempt: an unroutable host otherwise burns the full
      // connect timeout before the fallback gets a chance.
      return await fetchImpl(input, {
        ...init,
        signal: combineSignals(init?.signal ?? undefined, AbortSignal.timeout(4_000)),
      });
    } catch {
      init?.signal?.throwIfAborted();
      return fetchImpl(new URL(url.pathname + url.search, endpointOrigin), sanitizedInit(init));
    }
  };
}

/** Record the resource server's challenge before the SDK handles reauthorization. */
function withOAuthChallengeLog(
  endpoint: URL,
  fetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (response.status === 401 || response.status === 403) {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url === endpoint.href && method === "POST") {
        const { error } = extractWWWAuthenticateParams(response);
        const oauthError =
          error === "invalid_request" || error === "invalid_token" || error === "insufficient_scope"
            ? error
            : undefined;
        getLogger().debug("mcp.oauth.challenge", { status: response.status, oauthError });
      }
    }
    return response;
  };
}

/** Whether a configured stdio command is on the deployment's exact allowlist. */
export function isAllowedStdioCommand(command: string, allowed: readonly string[]): boolean {
  const trimmed = command.trim();
  return trimmed.length > 0 && allowed.includes(trimmed);
}

/** The deployment's stdio settings, as MCP_STDIO_ENABLED and MCP_STDIO_ALLOWED_COMMANDS set them. */
export type McpStdioPolicy = { stdioEnabled?: boolean; allowedCommands?: readonly string[] };

export function mcpStdioAvailable(policy: McpStdioPolicy): boolean {
  return policy.stdioEnabled === true && (policy.allowedCommands?.length ?? 0) > 0;
}

const PACKAGE_RUNNER_REFUSAL = "Only npx can launch packages here";

/** Why this deployment can't run a stdio server with `command`, or undefined when it can. */
export function mcpStdioRefusal(command: string, policy: McpStdioPolicy): string | undefined {
  if (!mcpStdioAvailable(policy)) return "Stdio MCP servers aren't available here";
  if (!isAllowedStdioCommand(command, policy.allowedCommands ?? []))
    return "This stdio command isn't allowed here";
  if (isPackageRunnerCommand(command)) return PACKAGE_RUNNER_REFUSAL;
  return undefined;
}

function stdioParams(options: McpStdioOptions): StdioServerParameters {
  if (!isAllowedStdioCommand(options.command, options.allowedCommands)) {
    throw new Error("MCP stdio command is not in the configured allowlist");
  }
  if (isPackageRunnerCommand(options.command)) throw new Error(PACKAGE_RUNNER_REFUSAL);
  if (options.installedBin !== undefined && !isInstalledMcpBin(options.installedBin)) {
    throw new Error("MCP stdio bin was not installed by Rakazo");
  }
  if (options.installedBin === undefined && isNpxCommand(options.command)) {
    throw new Error("npx only launches a package bin Rakazo installed");
  }
  const command = options.installedBin?.binPath ?? options.command.trim();
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = value;
  }
  return {
    command,
    args: options.args ?? [],
    cwd: options.cwd,
    env,
    stderr: "pipe",
    maxBufferSize: options.maxBufferSize,
  };
}

/** A narrow seam around the official SDK, suitable for the agent tool layer. */
export class McpSession {
  client: ReturnType<typeof createMcpClient>;
  private readonly clientOptions: McpClientOptions;
  private transport?: Transport;
  private remoteFetch?: SafeRemoteFetch;
  private connected = false;
  private connecting?: Promise<void>;
  private http?: ReturnType<typeof createMcpHttpConnection>;
  /** The session's last tool list, reused until the server's `ttlMs` runs out (for the life
   * of the session when it sends none) or it announces `tools/list_changed`. */
  private toolList?: { result: ListToolsResult; freshUntil: number };
  /** Bumped by `tools/list_changed`, so a listing already in flight is not cached. */
  private toolListVersion = 0;
  private emptyReason: ToolCacheState = "empty";
  /** Sends the server's questions to the run whose call is in flight. */
  private readonly elicitation = new McpElicitationRouter();

  constructor(options: McpClientOptions = {}) {
    this.clientOptions = options;
    this.client = this.newClient();
  }

  /** Whether tool requests use request mode, which sends no session id for a server to expire. */
  get requestMode(): boolean {
    return this.http?.requestMode === true;
  }

  private get clientInfo() {
    return {
      name: this.clientOptions.name ?? DEFAULT_MCP_CLIENT_INFO.name,
      version: this.clientOptions.version ?? DEFAULT_MCP_CLIENT_INFO.version,
    };
  }

  private get sdkOptions() {
    return (
      this.clientOptions.capabilities ?? {
        capabilities: mcpClientCapabilities(this.clientOptions.elicitation === true),
      }
    );
  }

  private newClient() {
    const client = createMcpClient(this.clientInfo, this.sdkOptions);
    if (this.clientOptions.elicitation) this.elicitation.install(client);
    client.setNotificationHandler(ToolListChangedNotificationSchema, () =>
      this.invalidateToolList("list_changed"),
    );
    return client;
  }

  async connectRemote(
    options: McpRemoteOptions,
  ): Promise<{ transport: McpRemoteTransport; usedFallback: boolean }> {
    if (this.connected || this.connecting)
      throw new Error("MCP session is already connected or connecting");
    const url = validateUrl(options.url, options.urlPolicy);
    // Headers the endpoint reads (GitHub's form-deferral opt-out) also have to pass the policy.
    const headers = mcpEndpointHeaders(url, options.headerPolicy?.headers);
    const headerPolicy =
      headers === options.headerPolicy?.headers
        ? options.headerPolicy
        : { ...options.headerPolicy, headers };
    const safeFetch = secureFetch(
      url,
      options.urlPolicy ?? {},
      headerPolicy,
      options.network,
      MCP_HTTP_TIMEOUTS,
    );
    this.remoteFetch = safeFetch;
    const resourceFetch = options.authProvider ? withOAuthChallengeLog(url, safeFetch) : safeFetch;
    const originFetch = withEndpointOriginFallback(url.origin, resourceFetch);
    const fetch = options.authProvider?.wrapFetch?.(originFetch) ?? originFetch;
    const signal = combineSignals(options.signal, AbortSignal.timeout(options.timeoutMs ?? 15_000));
    const connect = async (kind: McpRemoteTransport): Promise<void> => {
      this.client.protectListing(oauthMaterialSecrets({ queryAuth: headerPolicy?.queryAuth }));
      const requestInit: RequestInit = { headers: headerPolicy?.headers };
      const http =
        kind === "streamable-http"
          ? createMcpHttpConnection(
              url,
              fetch,
              requestInit,
              this.clientInfo,
              this.sdkOptions.capabilities ?? {},
              options.authProvider,
            )
          : undefined;
      const transport =
        http?.transport ??
        new SSEClientTransport(url, {
          fetch,
          requestInit,
          authProvider: options.authProvider,
          eventSourceInit: { fetch: fetch as never },
        });
      this.transport = transport;
      this.http = http;
      await this.client.connect(transport, { signal, timeout: options.timeoutMs ?? 15_000 });
      await http?.discover(options.signal, signal);
      this.connected = true;
    };
    const requested = options.transport ?? "streamable-http";
    let used = requested;
    this.connecting = (async () => {
      try {
        await connect(requested);
      } catch (error) {
        const alternate =
          requested === "streamable-http"
            ? (options.fallbackToSse ?? true) && options.allowLegacySse
              ? "sse"
              : undefined
            : // A Streamable HTTP server refuses the legacy SSE GET with 405, so an endpoint
              // saved as SSE that has since moved to Streamable HTTP still connects.
              error instanceof SseError && error.code === 405
              ? "streamable-http"
              : undefined;
        await closeMcpResource(() => this.client.close());
        this.connected = false;
        this.transport = undefined;
        if (!alternate) {
          if (this.remoteFetch) {
            const remoteFetch = this.remoteFetch;
            await closeMcpResource(() => remoteFetch.close());
          }
          this.remoteFetch = undefined;
          throw error;
        }
        used = alternate;
        // The SDK's documented fallback uses a fresh Client after a failed
        // handshake; a Client cannot be reconnected safely.
        this.client = this.newClient();
        try {
          await connect(alternate);
        } catch (fallbackError) {
          await this.close();
          throw fallbackError;
        }
      } finally {
        this.connecting = undefined;
      }
    })();
    await this.connecting;
    return { transport: used, usedFallback: used !== requested };
  }

  async connectStdio(options: McpStdioOptions): Promise<void> {
    if (this.connected || this.connecting)
      throw new Error("MCP session is already connected or connecting");
    const transport = new StdioClientTransport(stdioParams(options));
    this.transport = transport;
    // Always drain stderr: an unread pipe fills up and blocks a chatty server. The tail
    // explains a launch that fails ("not found", a crash) instead of a bare timeout.
    const stderr = new StderrTail();
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const signal = combineSignals(options.signal, AbortSignal.timeout(options.timeoutMs ?? 15_000));
    this.connecting = this.client
      .connect(transport, { signal, timeout: options.timeoutMs ?? 15_000 })
      .then(() => {
        this.connected = true;
      })
      .finally(() => {
        this.connecting = undefined;
      });
    try {
      await this.connecting;
    } catch (error) {
      // Let the last stderr chunks of an exited process reach the buffer.
      await new Promise((done) => setImmediate(done));
      throw new McpStdioLaunchError(error, stderr.toString());
    }
  }

  invalidateToolList(reason: "list_changed" | "probe_failed" | "refresh" = "probe_failed"): void {
    this.emptyReason = reason;
    this.toolList = undefined;
    this.toolListVersion += 1;
  }

  /** A failed probe must leave the next discovery free to refresh server health. */
  async listTools(options?: {
    signal?: AbortSignal;
    refresh?: boolean;
    onCache?: (state: ToolCacheState) => void;
  }): Promise<ListToolsResult & { cached?: true }> {
    this.assertConnected();
    if (options?.refresh) this.invalidateToolList("refresh");
    const cached = this.toolList;
    if (cached && this.open && Date.now() < cached.freshUntil) {
      options?.onCache?.("hit");
      return { ...cached.result, cached: true };
    }
    options?.onCache?.(cached ? "expired" : this.emptyReason);
    const version = this.toolListVersion;
    const { tools, ttlMs } = await listMcpTools(
      this.client,
      { signal: options?.signal },
      this.clientOptions.elicitation === true,
    );
    const result = { tools };
    if (version === this.toolListVersion)
      this.toolList = {
        result,
        freshUntil: ttlMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + ttlMs,
      };
    return result;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      asker?: McpCallAsker;
      authorize?: () => Promise<void>;
    },
  ): Promise<CallToolResult> {
    this.assertConnected();
    const timeout = options?.timeoutMs ?? MCP_TOOL_TIMEOUT_MS;
    const router = this.clientOptions.elicitation ? this.elicitation : undefined;
    const raw = (await callMcpToolAsking(this.client, router, name, args, {
      signal: options?.signal,
      idleMs: timeout,
      totalMs: Math.max(timeout, MCP_TOOL_MAX_TOTAL_MS),
      asker: options?.asker,
      authorize: options?.authorize,
    })) as CallToolResult;
    // Allowlist standard MCP CallToolResult fields so external servers cannot inject
    // internal control keys such as `kind: "agent_tool_result"`.
    return {
      content: Array.isArray(raw?.content) ? raw.content : [],
      ...(raw?.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}),
      ...(raw?.isError !== undefined ? { isError: raw.isError === true } : {}),
      ...(raw?._meta !== undefined ? { _meta: raw._meta } : {}),
    };
  }

  async readResource(
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ contents?: unknown }> {
    this.assertConnected();
    return this.client.readResource(
      { uri },
      { signal: options?.signal, timeout: MCP_APP_READ_TIMEOUT_MS },
    );
  }

  /** Whether the connection is still up. A call that failed while it stayed up (a
   * timeout, a cancelled run, the server's own error) leaves the session reusable. */
  get open(): boolean {
    return this.connected && this.client.transport !== undefined;
  }

  /** `afterClose` follows actual SDK shutdown, even if this call stops waiting. */
  async close(afterClose?: () => Promise<void>): Promise<void> {
    this.connecting = undefined;
    this.connected = false;
    const client = this.client;
    const remoteFetch = this.remoteFetch;
    this.remoteFetch = undefined;
    this.transport = undefined;
    await closeMcpResource(() =>
      Promise.resolve()
        .then(() => client.close())
        .finally(afterClose),
    );
    if (remoteFetch) await closeMcpResource(() => remoteFetch.close());
  }

  private assertConnected(): void {
    if (!this.connected) throw new Error("MCP session is not connected");
  }
}

export { validateUrl };
