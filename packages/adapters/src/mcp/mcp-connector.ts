import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
  SecretStore,
} from "@rakazo/adapter-kit";
import { isRecord, mcpApprovalProvider, requestDeadline, withAbort } from "@rakazo/core";
import type { McpServer, PrismaClient } from "@rakazo/db";
import { loadUsableBotMcpServers } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sanitizedError } from "@rakazo/logging/monitoring";
import { catalogToolPrefix } from "../approvals/approval-effect.js";
import {
  combineSignals,
  redactConnectorPayload,
  sanitizeConnectorError,
} from "../integrations/connector-safety.js";
import { mcpToolFields } from "../integrations/mcp-tool-metadata.js";
import { appendToolCompletionAudit } from "../runs/turn/tool-completion-audit.js";
import type { CatalogEntry } from "../tools/lazy-tool-catalog.js";
import {
  CATALOG_EXECUTE,
  CATALOG_SEARCH,
  catalogEntries,
  DIRECT_TOOL_LIMIT,
  deferredCatalogTools,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  loadCatalogEntry,
  resolveCatalogCall,
  UnknownCatalogToolError,
} from "../tools/lazy-tool-catalog.js";
import type { McpToolOutcome } from "./mcp-action-approval.js";
import { lookupMcpApprovalActions, McpApprovalConnectionChanged } from "./mcp-action-approval.js";
import { mcpToolAppResourceUri, readMcpApp } from "./mcp-app.js";
import {
  mcpCatalogGroups,
  UNAVAILABLE_TOOL,
  unavailableTool,
} from "./mcp-connector.tool-definition.js";
import { discoveryTiming } from "./mcp-discovery-timing.js";
import { DEFAULT_MCP_INSTALL_TIMEOUT_MS, defaultMcpPackagesRoot } from "./mcp-package-installer.js";
import { needsMcpReauthorization, reportExpiredMcpSignIn } from "./mcp-reconnect-card.js";
import type { McpServerHealthUpdate } from "./mcp-server-health.js";
import { MCP_TOOL_AUTH_FAILURE } from "./mcp-server-health.js";
import { withoutDuplicatedStructuredText } from "./mcp-structured-text.js";
import {
  currentMcpAssignment,
  mcpContinuationApproval,
  mcpPermissionTools,
  mcpToolAllowed,
  mcpToolName,
  reportAllowlistDrift,
  sharedMcpAssignment,
} from "./mcp-tool-permissions.js";
import type { McpSession } from "./mcp-transport.js";
import type { McpOAuthBroker, OAuthMaterial } from "./oauth/mcp-oauth.js";
import {
  expectedFailure,
  isRejectedTokenError,
  keepsMcpSession,
  McpDiscoveryTimeoutError,
  McpSecretChangedError,
  McpServerUnavailableError,
} from "./sessions/mcp-connection-errors.js";
import type { McpConnectorOptions, SessionEntry } from "./sessions/mcp-sessions.js";
import {
  closeEntry,
  DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
  DEFAULT_MCP_STDIO_IDLE_MS,
  DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS,
  McpSessions,
} from "./sessions/mcp-sessions.js";

export {
  DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
  DEFAULT_MCP_STDIO_IDLE_MS,
  DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS,
  type McpConnectorOptions,
} from "./sessions/mcp-sessions.js";

// Some servers return the same credential rejection as text in a tool
// error or as a JSON-RPC error instead of an HTTP challenge.
const MISSING_CREDENTIAL = "Request is missing required authentication credential.";

function toolAuthenticationFailed(result: CallToolResult) {
  if (!result.isError) return false;
  const error = result.structuredContent?.error ?? result.structuredContent;
  return (
    Boolean(result._meta?.["mcp/www_authenticate"]) ||
    (isRecord(error) && (error.code === 401 || error.status === "UNAUTHENTICATED")) ||
    result.content.some((block) => block.type === "text" && block.text.includes(MISSING_CREDENTIAL))
  );
}

/** A probe's health plus, when the server answered, the tools it listed under their approval names. */
export type McpServerProbe = McpServerHealthUpdate & {
  tools?: ReturnType<typeof mcpPermissionTools>;
};

/** After a failed discovery, runs skip the server for this long, doubling up to the max. */
const DISCOVERY_BACKOFF_MS = 30_000;
const DISCOVERY_BACKOFF_MAX_MS = 5 * 60_000;
/** A server that needs new credentials or a new address waits longer: retrying rarely
 * helps, but a failure that was only brief still gets another try. */
const RECONNECT_BACKOFF_MS = 60 * 60_000;

function isJsonRpcResultBody(message: string): boolean {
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

const GOOGLE_MCP_SERVICE_APIS: Record<string, string> = {
  "gmailmcp.googleapis.com": "gmail.googleapis.com",
  "calendarmcp.googleapis.com": "calendar-json.googleapis.com",
  "drivemcp.googleapis.com": "drive.googleapis.com",
  "docsmcp.googleapis.com": "docs.googleapis.com",
  "sheetsmcp.googleapis.com": "sheets.googleapis.com",
  "slidesmcp.googleapis.com": "slides.googleapis.com",
  "tasksmcp.googleapis.com": "tasks.googleapis.com",
  "chatmcp.googleapis.com": "chat.googleapis.com",
};

function googleApiEnableMessage(endpoint: string | null | undefined): string {
  const host = endpoint && URL.canParse(endpoint) ? new URL(endpoint).hostname : undefined;
  const library = (api: string) => `https://console.cloud.google.com/apis/library/${api}`;
  if (!host) {
    return "HTTP 403: Google rejected access to this MCP server. Enable its APIs in Google Cloud Console: https://console.cloud.google.com/apis/library";
  }
  const serviceApi = GOOGLE_MCP_SERVICE_APIS[host];
  if (serviceApi) {
    return `HTTP 403: Google rejected access to this MCP server. Enable both APIs in your Google Cloud project: ${library(serviceApi)} and ${library(host)}`;
  }
  return `HTTP 403: Google rejected access to this MCP server. Enable the API in your Google Cloud project: ${library(host)}`;
}

function discoveryErrorMessage(error: unknown, secrets: string[], endpoint?: string | null) {
  // The SDK includes the response body in the message but keeps the HTTP status separately.
  if (
    error instanceof StreamableHTTPError &&
    error.code !== undefined &&
    error.code >= 400 &&
    error.code < 600
  ) {
    // Google's MCP gateway returns HTTP 403 with the public tools/list JSON-RPC result body
    // when the backing Google Cloud API is disabled on the caller's project.
    if (error.code === 403 && isJsonRpcResultBody(error.message)) {
      return mcpApprovalProvider(endpoint) === "Google"
        ? googleApiEnableMessage(endpoint)
        : "HTTP 403: The server rejected access to this MCP endpoint.";
    }
    return sanitizeConnectorError(`HTTP ${error.code}: ${error.message}`, secrets);
  }
  return sanitizeConnectorError(error, secrets);
}

/** Reject after `timeoutMs` without cancelling `promise`, which may finish in the background. */
async function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise;
  const deadline = requestDeadline(timeoutMs, "MCP discovery timed out");
  try {
    return await withAbort(promise, deadline.signal);
  } catch (error) {
    if (deadline.signal.aborted) throw new McpDiscoveryTimeoutError(timeoutMs);
    throw error;
  } finally {
    deadline.dispose();
  }
}

/** Whether a catalog id addresses this server. */
function idNamesServer(id: string, server: { id: string; slug: string }): boolean {
  return id.startsWith(`${server.id}:`) || id.startsWith(`mcp__${server.slug}__`);
}

/** Whether a check after `since` (by this or another process) found the server working. */
function recoveredSince(
  server: { healthStatus?: string | null; healthCheckedAt?: Date | null },
  since: number,
): boolean {
  return server.healthStatus === "ok" && (server.healthCheckedAt?.getTime() ?? 0) > since;
}

function positiveInteger(value: string | undefined, allowZero = false): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && (allowZero ? parsed >= 0 : parsed > 0) ? parsed : undefined;
}

/** Stdio launch settings shared by the API and worker composition roots. */
export function mcpStdioOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Pick<
  McpConnectorOptions,
  "packagesDir" | "installTimeoutMs" | "startupTimeoutMs" | "idleMs" | "discoveryTimeoutMs"
> {
  return {
    packagesDir: defaultMcpPackagesRoot(env),
    installTimeoutMs:
      positiveInteger(env.MCP_STDIO_INSTALL_TIMEOUT_MS) ?? DEFAULT_MCP_INSTALL_TIMEOUT_MS,
    startupTimeoutMs:
      positiveInteger(env.MCP_STDIO_STARTUP_TIMEOUT_MS) ?? DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS,
    idleMs: positiveInteger(env.MCP_STDIO_IDLE_MS, true) ?? DEFAULT_MCP_STDIO_IDLE_MS,
    discoveryTimeoutMs:
      positiveInteger(env.MCP_DISCOVERY_TIMEOUT_MS, true) ?? DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
  };
}

/** Runtime MCP connector. Authorization is re-checked against the bot assignment on every call. */
export class McpConnector implements ConnectorProvider {
  private readonly sessions: McpSessions;
  private readonly probes = new Map<string, Promise<McpServerProbe>>();
  // Callers share a probe but decide independently whether to persist its result.
  private readonly pendingProbes = new Set<Promise<McpServerProbe>>();
  /** Last discovery failure per session key, returned by the unavailable stand-in tool. */
  private readonly unavailable = new Map<string, string>();
  /** Servers whose last discovery failed; runs skip them until `until`, per revision. */
  private readonly discoveryBackoff = new Map<
    string,
    {
      revision: number;
      since: number;
      until: number;
      delayMs: number;
      reason: string;
      expired: boolean;
      lastReportedRunId?: string;
    }
  >();
  // Each discovery attempt, including repeated catalog accesses, needs its own executionId.
  private discoverySeq = 0;
  constructor(
    private readonly prisma: PrismaClient,
    secrets: SecretStore,
    private readonly options: McpConnectorOptions = {},
    oauth?: McpOAuthBroker,
  ) {
    this.sessions = new McpSessions(prisma, secrets, options, oauth);
  }

  describe() {
    return {
      id: "mcp",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: true, secretsBrokered: true },
    };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const startedAt = Date.now();
    let tools: ConnectorTool[];
    try {
      if (context.mcpDiscovery && !context.pinnedWatch) {
        const assignments = await this.assignments(context);
        if (!assignments.length) return [];
        return deferredCatalogTools(
          catalogToolPrefix("mcp"),
          "mcp",
          "MCP",
          context.mcpDiscovery === "resume" ? await this.authorizedTools(context) : undefined,
        );
      }
      tools = await this.authorizedTools(context);
    } catch (error) {
      // The registry logs and drops a connector that throws, so the run would lose every
      // assigned server's tools with nothing in the thread to say so.
      await this.recordDiscoveryFailure(undefined, error, context, startedAt, []);
      throw error;
    }
    if (context.pinnedWatch || tools.length <= DIRECT_TOOL_LIMIT) return tools;
    // Keep wrappers off "mcp_": see lazyCatalogTools.
    return lazyCatalogTools(catalogToolPrefix("mcp"), "mcp", "MCP", catalogEntries(tools));
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    if (!call.route && call.tool.startsWith("mcp__")) {
      const args = { id: call.tool, arguments: call.args };
      if (!context.botId) {
        return resolveCatalogCall(
          { ...call, args },
          await this.viewerCatalogFor(context, call.tool, args),
        );
      }
      return resolveCatalogCall({ ...call, args }, await this.catalogFor(context, args));
    }
    // Wrappers have no resourceId; real tools always do.
    if (call.route?.resourceId || call.route?.toolName !== CATALOG_EXECUTE) return undefined;
    return resolveCatalogCall(call, await this.catalogFor(context, call.args));
  }

  /** Viewer-scoped catalog limited to servers matching the target `mcp__<slug>__` tool name.
   * Mirrors `catalogFor`: retries the target server's listing once per run if the cached list lacks the tool. */
  private async viewerCatalogFor(
    context: AdapterContext,
    toolName: string,
    lookup: Record<string, unknown>,
  ): Promise<CatalogEntry[]> {
    const entries = catalogEntries(await this.authorizedToolsForTarget(context, toolName));
    try {
      loadCatalogEntry(entries, lookup);
      return entries;
    } catch (error) {
      if (!(error instanceof UnknownCatalogToolError)) return entries;
      const relisted = this.relistedInRun.get(context.signal) ?? new Set<string>();
      this.relistedInRun.set(context.signal, relisted);
      return catalogEntries(
        await this.authorizedToolsForTarget(context, toolName, (serverId) => {
          if (relisted.has(serverId)) return false;
          relisted.add(serverId);
          return true;
        }),
      );
    }
  }

  /** Viewer-scoped read-only discovery limited to all-bots servers matching the target `mcp__<slug>__` tool name. */
  private async authorizedToolsForTarget(
    context: AdapterContext,
    toolName: string,
    refresh: (serverId: string) => boolean = () => false,
  ): Promise<ConnectorTool[]> {
    const usable = await usableMcpServerIn(this.prisma, context);
    const allServers = await this.prisma.mcpServer.findMany({
      where: { ...usable, allBots: true },
    });
    const ownSlugs = new Set(
      allServers.filter((server) => !server.organizationId).map((server) => server.slug),
    );
    const targetServers = allServers.filter(
      (server) =>
        (!server.organizationId || !ownSlugs.has(server.slug)) &&
        toolName.startsWith(`mcp__${server.slug}__`),
    );
    const results = await Promise.all(
      targetServers.map(async (server): Promise<ConnectorTool[]> => {
        const assignment = sharedMcpAssignment(server);
        const listed = await withDeadline(
          this.sessions.withSession(server, context, (session) =>
            session.listTools({ signal: context.signal, refresh: refresh(server.id) }),
          ),
          this.options.discoveryTimeoutMs ?? DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
        );
        return listed.tools
          .filter(
            (tool) =>
              mcpToolAllowed(assignment, tool.name) &&
              tool.annotations?.readOnlyHint === true &&
              !mcpContinuationApproval(tool.name).explicitApproval,
          )
          .map((tool) => ({
            name: mcpToolName(server.slug, tool.name),
            description: tool.description ?? tool.name,
            ...mcpToolFields(tool, server.transport === "stdio" ? undefined : server.endpoint),
            ...mcpContinuationApproval(tool.name),
            route: {
              connectorId: "mcp",
              resourceId: server.id,
              resourceRevision: server.revision,
              toolName: tool.name,
              appResourceUri: mcpToolAppResourceUri(tool),
            },
          }));
      }),
    );
    return results.flat();
  }

  /** Servers re-listed for a missing tool, per run (keyed by the run's signal). */
  private readonly relistedInRun = new WeakMap<AbortSignal, Set<string>>();

  /** The bot's catalog. Tool lists are cached per session, so a tool the cached lists lack
   * (added or renamed on the server since) lists its server again once per run before failing.
   * With `reportUnavailable`, a tool of a server that cannot be listed fails with the reason. */
  private async catalogFor(
    context: AdapterContext,
    lookup: Record<string, unknown>,
    reportUnavailable = true,
  ): Promise<CatalogEntry[]> {
    const id = String(lookup.id ?? "");
    const entries = catalogEntries(await this.authorizedTools(context, { id }));
    try {
      loadCatalogEntry(entries, lookup);
      return entries;
    } catch (error) {
      if (!(error instanceof UnknownCatalogToolError)) return entries;
      // Only the server the id names re-lists, once per run, so typos and repeated guesses
      // never spend a server's rate limit on more listings.
      const relisted = this.relistedInRun.get(context.signal) ?? new Set<string>();
      this.relistedInRun.set(context.signal, relisted);
      const fresh = catalogEntries(
        await this.authorizedTools(context, { id }, (serverId, slug) => {
          if (relisted.has(serverId)) return false;
          if (!idNamesServer(id, { id: serverId, slug })) return false;
          relisted.add(serverId);
          return true;
        }),
      );
      if (reportUnavailable) await this.assertServerListed(context, fresh, lookup);
      return fresh;
    }
  }

  /** Fail with the reason when the server that a missing tool's id names could not be listed. */
  private async assertServerListed(
    context: AdapterContext,
    entries: CatalogEntry[],
    lookup: Record<string, unknown>,
  ): Promise<void> {
    try {
      loadCatalogEntry(entries, lookup);
      return;
    } catch (error) {
      if (!(error instanceof UnknownCatalogToolError)) return;
    }
    const id = String(lookup.id ?? "");
    // `docs` and `docs__work` can both begin a tool's name; the longer one owns it.
    const server = (await this.assignments(context))
      .map((assignment) => assignment.server)
      .filter((candidate) => idNamesServer(id, candidate))
      .sort((a, b) => b.slug.length - a.slug.length)[0];
    if (
      server &&
      entries.some(
        ({ tool: { route } }) =>
          route?.resourceId === server.id && route.toolName === UNAVAILABLE_TOOL,
      )
    )
      throw new McpServerUnavailableError(this.unavailableMessage(server, context));
  }

  private unavailableMessage(server: McpServer, context: AdapterContext): string {
    const reason =
      this.unavailable.get(this.sessions.sessionKey(server, context)) ?? "it could not be started";
    return `MCP server "${server.name}" is unavailable: ${reason}`;
  }

  private async assignments(context: AdapterContext) {
    if (!context.botId) return [];
    const { assigned, shared } = await loadUsableBotMcpServers(this.prisma, {
      spaceId: context.spaceId,
      userId: context.userId,
      botId: context.botId,
    });
    const all = [...assigned, ...shared.map(sharedMcpAssignment)];
    // Only a pinned watch can disambiguate same-slug servers by route.
    const ownSlugs = new Set(
      all.filter((item) => !item.server.organizationId).map((item) => item.server.slug),
    );
    return all.filter(
      (item) =>
        context.pinnedWatch || !item.server.organizationId || !ownSlugs.has(item.server.slug),
    );
  }

  private async authorizedTools(
    context: AdapterContext,
    { id, group }: { id?: string; group?: string } = {},
    refresh: (serverId: string, slug: string) => boolean = () => false,
  ): Promise<ConnectorTool[]> {
    const assignments = await this.assignments(context);
    const catalogGroups = mcpCatalogGroups(assignments.map(({ server }) => server));
    // A canonical id addresses one server. Unqualified names still need collision checks.
    const target = id && assignments.find(({ server }) => id.startsWith(`${server.id}:`));
    const groups = await Promise.all(
      (target ? [target] : assignments).map(async (assignment): Promise<ConnectorTool[]> => {
        const startedAt = Date.now();
        const server = assignment.server;
        const catalogGroup = catalogGroups.get(server.id);
        if (group && catalogGroup?.toLowerCase() !== group.toLowerCase()) return [];
        const key = this.sessions.sessionKey(server, context);
        const previous = this.sessions.get(key);
        const live = previous?.revision === server.revision;
        const timing = discoveryTiming(
          server,
          context.runId,
          live ? "present" : previous ? "revision_changed" : "absent",
        );
        // Relist idle sessions to pick up tools added without a list_changed notification.
        const idleMs = this.options.idleMs ?? DEFAULT_MCP_STDIO_IDLE_MS;
        const lastUsedAt = previous?.lastUsedAt;
        const idle = idleMs > 0 && lastUsedAt !== undefined && Date.now() - lastUsedAt >= idleMs;
        // A package still installing finishes in the background; this run goes on without it.
        if (!live && this.sessions.isInstalling(key)) {
          timing.finish("installing");
          const reason =
            "it is still installing its package; its tools will be available on a later turn";
          this.unavailable.set(key, reason);
          return [unavailableTool(server, reason, catalogGroup)];
        }
        // A server that just failed is not retried on every turn; a live session, a new
        // revision (the user changed it), or a later successful check recorded by any
        // process (e.g. Test connection in the API) ends the wait early.
        const backoff = this.discoveryBackoff.get(key);
        if (
          !live &&
          backoff?.revision === server.revision &&
          Date.now() < backoff.until &&
          !recoveredSince(server, backoff.since)
        ) {
          timing.finish("backoff");
          // Discovery can first fail outside a run or in another bot's chat. Keep the
          // network backoff, but let each run offer its own assigned server's card.
          if (
            backoff.expired &&
            "botId" in assignment &&
            context.runId &&
            context.runId !== backoff.lastReportedRunId
          ) {
            backoff.lastReportedRunId = context.runId;
            await reportExpiredMcpSignIn(
              { prisma: this.prisma, events: this.options.events },
              context,
              server,
            );
          }
          return [unavailableTool(server, backoff.reason, catalogGroup)];
        }
        let entry: SessionEntry | undefined;
        // Past the deadline this run stops waiting for its own tools/list request only;
        // the session and other calls on it carry on.
        const listing = new AbortController();
        try {
          let peer: string | undefined;
          const listed = await withDeadline(
            this.sessions.withSession(server, context, (session) => {
              entry = this.sessions.get(key);
              peer = session.client.getServerVersion()?.name;
              const reason = idle
                ? "idle"
                : refresh(assignment.serverId, server.slug)
                  ? "lookup_miss"
                  : undefined;
              return timing.list(reason, (onCache) =>
                session.listTools({
                  signal: AbortSignal.any([context.signal, listing.signal]),
                  refresh: !!reason,
                  onCache,
                }),
              );
            }),
            this.options.discoveryTimeoutMs ?? DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
          );
          timing.finish("ok", listed.tools.length);
          this.discoveryBackoff.delete(key);
          this.unavailable.delete(key);
          // Only a listing the server answered says it is healthy; a cached one says nothing.
          if (!listed.cached && server.healthMessage !== MCP_TOOL_AUTH_FAILURE)
            void this.sessions.recordHealth(
              assignment.server.id,
              { status: "ok", message: null, toolCount: listed.tools.length },
              { revision: server.revision },
            );
          reportAllowlistDrift(assignment, listed.tools, context);
          return listed.tools
            .filter((tool) => mcpToolAllowed(assignment, tool.name))
            .map((tool) => ({
              name: mcpToolName(server.slug, tool.name),
              description: tool.description ?? tool.name,
              ...mcpToolFields(tool, server.transport === "stdio" ? undefined : server.endpoint, {
                peer,
                serverName: server.name,
                approval: {
                  connection: {
                    id: server.id,
                    name: server.name,
                    revision: server.organizationId ? server.revision : undefined,
                  },
                  lookup: (name, args, signal) => {
                    const lookupContext = { ...context, signal };
                    return lookupMcpApprovalActions(
                      this.prisma,
                      server,
                      { wrapper: tool.name, lookup: name },
                      lookupContext,
                      (current, recheck) =>
                        this.invokeMcpTool(current, lookupContext, (session) =>
                          session.callTool(name, args, { signal, authorize: recheck }),
                        ),
                    );
                  },
                },
              }),
              ...mcpContinuationApproval(tool.name),
              route: {
                connectorId: "mcp",
                resourceId: assignment.serverId,
                resourceRevision: assignment.server.revision,
                toolName: tool.name,
                catalogGroup,
                appResourceUri: mcpToolAppResourceUri(tool),
              },
            }));
        } catch (error) {
          const observedAt = new Date();
          timing.finish(
            error instanceof McpDiscoveryTimeoutError
              ? "timeout"
              : context.signal.aborted
                ? "cancelled"
                : "error",
          );
          if (error instanceof McpDiscoveryTimeoutError) listing.abort(error);
          // Local shutdown says nothing about the server. Skip failure reporting and backoff.
          if (this.sessions.isClosed) return [];
          // Capture material before eviction so the audited reason stays redacted, the
          // same reason execute() captures it before callTool.
          const material = (entry ?? this.sessions.get(key))?.material;
          const secrets = [
            ...(material ? this.sessions.oauthSecrets(material) : []),
            ...((entry ?? this.sessions.get(key))?.launchSecrets ?? []),
          ];
          const reason = this.sessions.isInstalling(key)
            ? "it is still installing its package; its tools will be available on a later turn"
            : discoveryErrorMessage(error, secrets, assignment.server.endpoint);
          // A single unavailable server must not hide tools from other connectors.
          // A cancelled run says nothing about the server.
          const expected = context.signal.aborted ? "unreachable" : expectedFailure(error);
          if (expected)
            getLogger().warn(`mcp discovery failed for server ${assignment.server.slug}`, {
              reason,
            });
          else
            getLogger().error(
              "mcp.discovery.failed",
              sanitizedError(error, (text) => sanitizeConnectorError(new Error(text), secrets)),
              {
                "connector.id": assignment.server.id,
              },
            );
          // Publish the failure before cleanup yields, so another turn sees the retry deadline
          // and a later recovery cannot be overwritten when this session finishes closing.
          // A rotation can also exhaust the retry without leaving a usable replacement.
          const superseded =
            error instanceof McpSecretChangedError &&
            this.sessions.get(key)?.revision === server.revision;
          const expired = needsMcpReauthorization(error);
          if (!superseded) this.unavailable.set(key, reason);
          // A cancelled run says nothing about the server, and an install that outlived the
          // deadline is still on its way.
          if (!superseded && !context.signal.aborted && !this.sessions.isInstalling(key)) {
            void this.sessions.recordHealth(
              assignment.server.id,
              { status: "error", message: reason, observedAt },
              { revision: server.revision },
            );
            const delayMs = Math.min(
              (backoff?.revision === server.revision ? backoff.delayMs * 2 : 0) ||
                DISCOVERY_BACKOFF_MS,
              DISCOVERY_BACKOFF_MAX_MS,
            );
            this.discoveryBackoff.set(key, {
              revision: server.revision,
              since: observedAt.getTime(),
              // Reconnecting or editing the server bumps its revision, and Test connection
              // records a recovery, so either ends this wait early.
              until:
                observedAt.getTime() + (expected === "reconnect" ? RECONNECT_BACKOFF_MS : delayMs),
              delayMs,
              reason,
              expired,
              lastReportedRunId: context.runId,
            });
          }
          await this.sessions.evictOnFailure(key, error, context.signal);
          await this.recordDiscoveryFailure(
            assignment.server.slug,
            error,
            context,
            startedAt,
            secrets,
          );
          // Only the bot's own assignment: the card's Authorize re-approves it.
          if (expired && "botId" in assignment)
            await reportExpiredMcpSignIn(
              { prisma: this.prisma, events: this.options.events },
              context,
              server,
            );
          return [unavailableTool(server, reason, catalogGroup)];
        }
      }),
    );
    return groups.flat();
  }

  /**
   * Leave a failed discovery where every other tool outcome is already visible, as an
   * `agent.tool.completed` event with `outcome: "error"`. Losing a server's tools is
   * otherwise invisible: the run still ends `completed` and the model simply never sees
   * them. Discovery outside a run (settings, tool pickers) has no thread to attach to, so
   * there the log line stays the only trace.
   */
  private async recordDiscoveryFailure(
    slug: string | undefined,
    error: unknown,
    context: AdapterContext,
    startedAt: number,
    secrets: string[],
  ): Promise<void> {
    const events = this.options.events;
    if (!events || !context.runId || !context.botId) return;
    const run = await this.prisma.run
      .findUnique({ where: { id: context.runId }, select: { threadId: true } })
      .catch(() => null);
    if (!run) return;
    await appendToolCompletionAudit(
      { events },
      {
        spaceId: context.spaceId,
        threadId: run.threadId,
        botId: context.botId,
        runId: context.runId,
      },
      {
        name: slug ? `mcp__${slug}__discovery` : "mcp__discovery",
        executionId: `mcp-discovery-${slug ?? "all"}-${context.runId}-${this.discoverySeq++}`,
        durationMs: Date.now() - startedAt,
        error,
      },
      secrets,
    );
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    if (call.route?.connectorId !== "mcp") {
      yield { type: "error", message: `MCP route required for ${call.tool}` };
      return;
    }
    if (isLazyCatalogControlRoute(call.route)) {
      try {
        yield* executeLazyCatalogControl(
          call,
          call.route.toolName === CATALOG_SEARCH
            ? catalogEntries(
                await this.authorizedTools(context, {
                  group: String(call.args.group ?? "").trim(),
                }),
              )
            : // find_tool (withCatalogSchemas) asks every catalog for each id, and any error
              // but "unknown" drops that catalog's other hits.
              await this.catalogFor(context, call.args, !call.withCatalogSchemas),
          (resolved) => this.execute(resolved, context),
        );
      } catch (error) {
        yield { type: "error", message: sanitizeConnectorError(error) };
      }
      return;
    }
    if (!call.route.resourceId) {
      yield { type: "error", message: `MCP route required for ${call.tool}` };
      return;
    }
    const viewerOnly = !context.botId;
    const assignment = viewerOnly
      ? await this.prisma.mcpServer
          .findFirst({
            where: {
              ...(await usableMcpServerIn(this.prisma, context)),
              id: call.route.resourceId,
              allBots: true,
            },
          })
          .then((server) => (server ? sharedMcpAssignment(server) : null))
      : await currentMcpAssignment(this.prisma, call.route.resourceId, context);
    if (assignment && call.route.toolName === UNAVAILABLE_TOOL) {
      yield { type: "error", message: this.unavailableMessage(assignment.server, context) };
      return;
    }
    if (!assignment || !mcpToolAllowed(assignment, call.route.toolName)) {
      yield {
        type: "error",
        message: viewerOnly
          ? "MCP server is not available to this viewer"
          : "MCP tool is not assigned to this bot",
      };
      return;
    }
    if (viewerOnly) {
      const targetToolName = call.route.toolName;
      let readOnly = false;
      try {
        const listed = await this.sessions.withSession(assignment.server, context, (session) =>
          session.listTools({ signal: context.signal }),
        );
        const match = listed.tools.find((tool) => tool.name === targetToolName);
        readOnly =
          match?.annotations?.readOnlyHint === true &&
          !mcpContinuationApproval(targetToolName).explicitApproval;
      } catch (error) {
        yield { type: "error", message: sanitizeConnectorError(error) };
        return;
      }
      if (!readOnly) {
        yield { type: "error", message: "MCP tools without readOnlyHint require a bot context" };
        return;
      }
    }
    if (call.approvalBinding && assignment.server.revision !== call.route.resourceRevision) {
      yield { type: "error", message: new McpApprovalConnectionChanged().message };
      return;
    }
    const { server } = assignment;
    const { toolName, appResourceUri } = call.route;
    const { askPerson } = context;
    const requestedBy =
      server.transport === "stdio" ? undefined : mcpApprovalProvider(server.endpoint);
    const outcome = await this.invokeMcpTool(
      server,
      context,
      (session) =>
        session.callTool(toolName, call.args, {
          signal: context.signal,
          authorize: async () => {
            const current = await currentMcpAssignment(this.prisma, server.id, context);
            if (
              !current ||
              current.server.revision !== server.revision ||
              !mcpToolAllowed(current, toolName)
            )
              throw new McpApprovalConnectionChanged();
          },
          asker: {
            owner: context.runId ?? context.operationId,
            source: server.name,
            ask:
              requestedBy && askPerson
                ? (question, signal) => askPerson({ ...question, requestedBy }, signal)
                : askPerson,
          },
        }),
      call.approvalBinding,
    );
    if ("error" in outcome) {
      yield { type: "error", message: outcome.error };
      return;
    }
    const { result, secrets } = outcome;
    const deduplicatedContent = withoutDuplicatedStructuredText(
      result.content,
      result.structuredContent,
      result.isError === true,
    );
    const modelResult =
      deduplicatedContent === result.content ||
      (Array.isArray(deduplicatedContent) &&
        Array.isArray(result.content) &&
        deduplicatedContent.length === result.content.length)
        ? result
        : { ...result, content: deduplicatedContent };
    yield { type: "result", data: redactConnectorPayload(modelResult, secrets) };
    const app = await readMcpApp(
      server.name,
      call.withApp ? appResourceUri : undefined,
      result,
      (uri) =>
        this.sessions.withSession(
          server,
          context,
          (session) => session.readResource(uri, { signal: context.signal }),
          // Not a tool request, so it carries the session id in either mode.
          { sendsSessionId: true },
        ),
      secrets,
    );
    if (app) yield { type: "app", app };
  }

  private async invokeMcpTool(
    server: McpServer,
    context: AdapterContext,
    invoke: (session: McpSession) => Promise<CallToolResult>,
    approvalBinding?: object,
  ): Promise<McpToolOutcome> {
    const key = this.sessions.sessionKey(server, context);
    // Capture credentials before the call in case a concurrent call replaces the session.
    // Read the material afterwards so redaction also covers in-place OAuth refresh.
    let used: McpSession | undefined;
    let material: OAuthMaterial | undefined;
    let launchSecrets: string[] = [];
    const secrets = () => [
      ...(material ? this.sessions.oauthSecrets(material) : []),
      ...launchSecrets,
    ];
    const recordAuth = async (failed: boolean) => {
      await this.sessions.recordHealth(
        server.id,
        failed
          ? { status: "error", message: MCP_TOOL_AUTH_FAILURE }
          : { status: "ok", toolCount: server.healthToolCount, toolSucceeded: true },
        { revision: server.revision },
      );
      const events = this.options.events;
      if (events?.publishSpaceChange)
        await bestEffort(
          "signal MCP connection change",
          events.publishSpaceChange(context.spaceId, "capabilities"),
        );
    };
    try {
      return await this.sessions.withSession(server, context, async (session) => {
        used = session;
        if (approvalBinding && approvalBinding !== session)
          throw new McpApprovalConnectionChanged();
        const entry = this.sessions.get(key);
        material = entry?.material;
        launchSecrets = entry?.launchSecrets ?? [];
        const result = await invoke(session);
        if (toolAuthenticationFailed(result)) await recordAuth(true);
        else if (!result.isError && server.healthMessage === MCP_TOOL_AUTH_FAILURE)
          await recordAuth(false);
        return {
          result,
          binding: session,
          secrets: secrets(),
        };
      });
    } catch (error) {
      if (error instanceof McpApprovalConnectionChanged) return { error: error.message };
      // Drop broken connections. Leave a replacement session or an open session with a
      // cancellation or protocol error alone.
      const replaced = used !== undefined && this.sessions.get(key)?.session !== used;
      if (
        !replaced &&
        !context.signal.aborted &&
        (error instanceof UnauthorizedError ||
          ((error instanceof StreamableHTTPError || error instanceof SseError) &&
            error.code === 401) ||
          (error instanceof McpError && error.message.includes(MISSING_CREDENTIAL)) ||
          isRejectedTokenError(error) ||
          needsMcpReauthorization(error))
      )
        await recordAuth(true);
      if (!replaced && !keepsMcpSession(used, error, context.signal))
        await this.sessions.evictOnFailure(key, error, context.signal);
      return { error: sanitizeConnectorError(error, secrets()) };
    }
  }

  /**
   * Launch (or reuse) a server once and list its tools, for the settings "Test connection"
   * and the check after a save. A live session in this process is reused; otherwise an
   * isolated session is started and stopped again. Concurrent probes of one server share a
   * result. The outcome is recorded as the server's health unless `recordHealth` is `false`,
   * and returned.
   */
  async probe(
    server: McpServer,
    context: { spaceId: string; userId: string; signal?: AbortSignal; recordHealth?: boolean },
  ): Promise<McpServerProbe> {
    const timeoutMs =
      (this.options.installTimeoutMs ?? DEFAULT_MCP_INSTALL_TIMEOUT_MS) +
      (this.options.startupTimeoutMs ?? DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS) +
      30_000;
    const adapterContext: AdapterContext = {
      operationId: `mcp-probe-${server.id}`,
      traceId: `mcp-probe-${server.id}`,
      spaceId: context.spaceId,
      userId: context.userId,
      signal: combineSignals(context.signal, AbortSignal.timeout(timeoutMs)),
    };
    const recordHealth = context.recordHealth !== false;
    const key = this.sessions.sessionKey(server, adapterContext);
    const probeKey = `${key} ${server.revision}`;
    let promise = this.probes.get(probeKey);
    if (!promise) {
      promise = this.runProbe(server, adapterContext, key, recordHealth).finally(() => {
        if (this.probes.get(probeKey) === promise) this.probes.delete(probeKey);
      });
      this.probes.set(probeKey, promise);
    }
    const result = this.finishProbe(server, key, recordHealth, promise);
    this.pendingProbes.add(result);
    try {
      return await result;
    } finally {
      this.pendingProbes.delete(result);
    }
  }

  private async finishProbe(
    server: McpServer,
    key: string,
    recordHealth: boolean,
    probe: Promise<McpServerProbe>,
  ): Promise<McpServerProbe> {
    const update = await probe;
    // Listing tools is insufficient evidence that a rejected tool call will work.
    if (recordHealth && update.status === "ok" && server.healthMessage === MCP_TOOL_AUTH_FAILURE)
      return { ...update, status: "error", message: MCP_TOOL_AUTH_FAILURE };
    if (update.status === "unknown") {
      // Save marks stdio servers installing even when the package is already present.
      if (recordHealth && server.transport === "stdio")
        await this.sessions.clearInstallation(server);
      return update;
    }
    if (recordHealth) {
      await this.sessions.recordHealth(server.id, update, {
        force: true,
        revision: server.revision,
      });
    } else {
      // The caller may persist this result itself. Keep an active install's entry because its
      // settlement checks that identity before clearing the installing status.
      this.sessions.clearProbeHealth(server.id);
    }
    // A probe can time out before it reaches listTools. The next discovery needs a
    // server response to replace the failed health observation on a surviving session.
    if (update.status === "error") {
      const live = this.sessions.get(key);
      if (live?.revision === server.revision) live.session.invalidateToolList();
    }
    return update;
  }

  private async runProbe(
    server: McpServer,
    context: AdapterContext,
    key: string,
    recordHealth: boolean,
  ): Promise<McpServerProbe> {
    let secrets: string[] = [];
    let standalone: Parameters<typeof closeEntry>[0] | undefined;
    // A process this one already runs (or is starting) answers; never launch a second.
    const shared = this.sessions.hasRevision(key, server.revision);
    try {
      let tools: Tool[];
      let peer: string | undefined;
      if (shared) {
        ({ tools } = await this.sessions.withSession(
          server,
          context,
          (session) => {
            peer = session.client.getServerVersion()?.name;
            const material = this.sessions.get(key)?.material;
            secrets = [
              ...(material ? this.sessions.oauthSecrets(material) : []),
              ...(this.sessions.get(key)?.launchSecrets ?? []),
            ];
            return session.listTools({ signal: context.signal, refresh: true });
          },
          { recordHealth },
        ));
      } else {
        const connected = await this.sessions.connectSession(server, context, () => undefined, {
          recordHealth,
        });
        standalone = connected;
        secrets = [
          ...this.sessions.oauthSecrets(connected.material),
          ...(connected.launchSecrets ?? []),
        ];
        peer = connected.session.client.getServerVersion()?.name;
        ({ tools } = await connected.session.listTools({ signal: context.signal }));
      }
      this.unavailable.delete(key);
      this.discoveryBackoff.delete(key);
      return {
        status: "ok",
        message: null,
        observedAt: new Date(),
        toolCount: tools.length,
        tools: mcpPermissionTools(server, tools, peer),
      };
    } catch (error) {
      if (this.sessions.isClosed) return { status: "unknown" };
      // Discovery can reconnect while the failed session is still closing.
      const observedAt = new Date();
      if (shared) await this.sessions.evictOnFailure(key, error, context.signal);
      return {
        status: "error",
        message: discoveryErrorMessage(error, secrets, server.endpoint),
        observedAt,
      };
    } finally {
      if (standalone) await closeEntry(standalone);
    }
  }

  close(): Promise<void> {
    return this.sessions.close(this.pendingProbes);
  }

  reapIdle(now = Date.now()): Promise<number> {
    return this.sessions.reapIdle(now);
  }
}
