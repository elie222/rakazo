import { ORPCError } from "@orpc/server";
import type {
  McpOAuthBroker,
  McpOAuthSummary,
  McpServerHealthUpdate,
  McpServerProbe,
  McpStdioPolicy,
} from "@rakazo/adapters";
import {
  assertNoMcpEndpointCredential,
  assertSafeRemoteUrl,
  buildMcpCredentialBlob,
  MCP_DYNAMIC_REGISTRATION_UNSUPPORTED,
  mcpServerHealthDto,
  mcpStdioRefusal,
  recordMcpServerHealth,
  removeMcpServersInTransaction,
  writeMcpServerHealth,
} from "@rakazo/adapters";
import type {
  Actor,
  McpServer,
  McpServerConfigInput,
  RpcInput,
  SpaceAvailability,
} from "@rakazo/contracts";
import {
  ConnectionSetupError,
  MCP_OAUTH_CLIENT_REQUIRED,
  MCP_SERVER_IN_ORGANIZATION,
  McpServerSchema,
  McpToolNamesSchema,
  mcpOAuthEnvReferences,
} from "@rakazo/contracts";
import {
  ClientError,
  canReuseMcpOAuthClient,
  mcpAppLogo,
  mcpEndpointRequiresOAuthClient,
  mcpPresetForEndpoint,
  mcpPresetLogo,
  sharedGoogleClientSource,
} from "@rakazo/core";
import type { McpServer as McpServerRow } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  assertMcpConnectionAllowed,
  assertNameFreeWhereAvailable,
  assertPersonalToolAllowed,
  assertToolAllowed,
  lockManagedOrganization,
  managedOrganizationId,
  mcpServerIn,
  OrganizationAdminRequiredError,
  organizationMcpServerWhere,
  organizationServerAt,
  Prisma,
  personalOrManagedOrganizationItemIn,
  readJsonColumn,
  serverSecretIn,
  spaceAvailability,
  ToolNotAllowedError,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { markExpectedFailure } from "@rakazo/logging/hono";
import { isAdmin } from "../auth/admins.js";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import { userAddedAvailability } from "../spaces/name-claims.js";
import {
  signalCapabilitiesChange,
  signalSpaceCapabilities,
} from "../spaces/organization-capabilities.js";
import type { McpSecretMaterial } from "./mcp-material.js";
import { legacyMcpArgs } from "./mcp-material.js";

/** Who is looking: their Space, the organization they manage there, and this deployment's OAuth callback URL. */
type McpViewer = {
  spaceId: string;
  managedOrganizationId: string | null;
  oauthRedirectUri: string;
};

/** The OAuth redirect URI this deployment accepts for MCP sign-ins. */
export function mcpOAuthCallbackUri(webOrigin: string): string {
  return new URL("/mcp/oauth/callback", webOrigin).toString();
}

export function mcpServerDto(
  row: {
    id: string;
    spaceId: string | null;
    organizationId?: string | null;
    organizationTools?: unknown;
    slug: string;
    name: string;
    description: string;
    transport: string;
    endpoint: string | null;
    command: string | null;
    args: unknown;
    hasArgs: boolean;
    env: unknown;
    files: unknown;
    headers: unknown;
    secretId: string | null;
    installId?: string | null;
    accountOfId?: string | null;
    allSpaces?: boolean;
    availableIn?: Array<{ spaceId: string }>;
    allBots?: boolean;
    enabled: boolean;
    verbatimResults?: boolean;
    revision: number;
    healthStatus: string;
    healthMessage: string | null;
    healthToolCount: number | null;
    healthCheckedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  },
  oauth: McpOAuthSummary,
  viewer: McpViewer,
): McpServer {
  const organizationId = row.organizationId ?? null;
  const keysOf = (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
  const envKeys = keysOf(row.env);
  const headerKeys = keysOf(row.headers);
  const manageable = organizationId === null || organizationId === viewer.managedOrganizationId;
  const health = mcpServerHealthDto(row, oauth.defaultClient);
  // Some protected servers list tools anonymously. A client registration alone
  // cannot authorize those tools, even when discovery succeeded.
  const missingGrant =
    row.transport !== "stdio" &&
    oauth.status !== "connected" &&
    !oauth.hasBearerToken &&
    !oauth.hasRequestHeaders &&
    mcpEndpointRequiresOAuthClient(row.endpoint);
  if (missingGrant && !oauth.clientId && !oauth.defaultClient) {
    health.status = "error";
    health.code = MCP_OAUTH_CLIENT_REQUIRED;
    health.message = MCP_DYNAMIC_REGISTRATION_UNSUPPORTED;
  }
  return {
    id: row.id,
    // An organization's server is in no one Space; it reads as in the viewer's.
    spaceId: row.spaceId ?? viewer.spaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    transport: normalizeMcpTransport(row.transport),
    endpoint: row.endpoint,
    logo: mcpAppLogo(row.endpoint) ?? mcpPresetLogo(row.endpoint) ?? null,
    command: row.command,
    hasArgs: row.hasArgs || legacyMcpArgs(row.args).length > 0,
    envKeys,
    fileKeys: keysOf(row.files),
    headerKeys,
    installId: row.installId ?? null,
    // A lone OAuth generation marker keeps a secret row without holding a credential.
    hasSecret: row.secretId !== null && oauth.credential,
    // A successful remote probe with a saved bearer token needs no OAuth grant.
    oauthStatus: missingGrant
      ? "reconnect"
      : oauth.status === "reconnect" &&
          oauth.hasBearerToken &&
          row.transport !== "stdio" &&
          row.healthStatus === "ok"
        ? "none"
        : oauth.status,
    oauthClientId: oauth.clientId,
    // Only someone who can edit the server needs its issuer, whose query may carry a value.
    oauthAuthorizationServer: manageable ? oauth.authorizationServer : null,
    oauthRedirectUri: viewer.oauthRedirectUri,
    accountOfId: row.accountOfId ?? null,
    enabled: row.enabled,
    verbatimResults: row.verbatimResults ?? false,
    revision: row.revision,
    health,
    availability: spaceAvailability({
      ...row,
      spaceId: row.spaceId ?? viewer.spaceId,
      allSpaces: row.allSpaces ?? false,
    }),
    allBots: row.allBots ?? false,
    organization: organizationId !== null,
    ...(organizationId && manageable
      ? {
          organizationTools:
            row.organizationTools == null
              ? null
              : readJsonColumn(
                  McpToolNamesSchema,
                  row.organizationTools,
                  { table: "mcp_servers", column: "organizationTools", id: row.id },
                  { fallback: [] },
                ),
        }
      : {}),
    manageable,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The persisted column uses the `McpTransportSchema` enum (underscores), but
 * plugin `mcp.json`, docs and hand-edited rows commonly use the hyphenated
 * `streamable-http` spelling; importers normalize it on write, while the read
 * DTO used to cast the raw value and then failed the RPC output schema. The
 * runtime connector already treats every non-`sse`/non-`stdio` transport as
 * remote streamable HTTP, so legacy spellings normalize the same way here.
 */
function normalizeMcpTransport(transport: string): McpServer["transport"] {
  if (transport === "sse" || transport === "stdio" || transport === "streamable_http") {
    return transport;
  }
  return "streamable_http";
}

/**
 * Validate list DTOs against the same `McpServerSchema` the RPC output enforces,
 * but per row: one corrupt or unreadable row must not fail `mcp/servers/list`
 * as a whole (which hides every healthy server and leaves the bad row
 * unrepairable from the UI). Failing rows are logged with their id and skipped;
 * the response shape is unchanged.
 */
export function filterValidMcpServerDtos(dtos: McpServer[]): McpServer[] {
  const valid: McpServer[] = [];
  for (const dto of dtos) {
    const parsed = McpServerSchema.safeParse(dto);
    if (parsed.success) {
      valid.push(parsed.data);
      continue;
    }
    getLogger().warn("Skipping MCP server row that fails the output schema", {
      "mcp.server.id": dto.id,
      issues: parsed.error.issues
        .map((issue) => `${issue.path.join(".")}:${issue.code}`)
        .join("; "),
    });
  }
  // A failed registration probe can predate the parent's client. Let the account
  // start sign-in instead of blocking it behind a second client setup form.
  const byId = new Map(valid.map((server) => [server.id, server]));
  const personal = valid.filter((row) => row.enabled && !row.organization && !row.accountOfId);
  for (const account of valid) {
    if (
      account.health.code !== MCP_OAUTH_CLIENT_REQUIRED ||
      account.oauthClientId ||
      account.organization ||
      account.headerKeys.length
    )
      continue;
    const parent = account.accountOfId ? byId.get(account.accountOfId) : undefined;
    if (
      account.accountOfId
        ? parent && !parent.organization && canReuseMcpOAuthClient(parent, account.endpoint)
        : sharedGoogleClientSource(account.endpoint, personal)
    ) {
      account.health = {
        status: "unknown",
        message: null,
        code: null,
        toolCount: null,
        checkedAt: null,
      };
    }
  }
  return valid;
}

export const MCP_OAUTH_PENDING_MESSAGE = "Connect this server's account to check it.";

/** Private server endpoints require explicit operator configuration. */
export function mayUsePrivateEndpoint(deps: Pick<RouterDeps, "env">): boolean {
  return deps.env.mcpAllowPrivateEndpoint === true;
}

export function mcpStdioPolicy(deps: Pick<RouterDeps, "env">): McpStdioPolicy {
  return {
    stdioEnabled: deps.env.mcpStdioEnabled,
    allowedCommands: deps.env.mcpStdioAllowedCommands,
  };
}

export async function newMcpServerOwner(
  deps: Pick<RouterDeps, "prisma">,
  actor: Actor,
  shared = false,
) {
  if (!shared) await assertPersonalToolAllowed(deps.prisma, actor.spaceId, "mcp");
  await assertToolAllowed(deps.prisma, actor);
  const organizationId = shared ? await managedOrganizationId(deps.prisma, actor) : undefined;
  if (organizationId === null) throw new OrganizationAdminRequiredError();
  return organizationId;
}

/** A stdio server runs with the API's and worker's own access, so only admins add or change one. */
export async function assertMcpStdioAdmin(
  actor: Actor,
  deps: Pick<RouterDeps, "env" | "prisma">,
): Promise<void> {
  if (!(await isAdmin(deps, actor.userId)))
    throw new ORPCError("FORBIDDEN", { message: "Only admins can add local MCP servers" });
}

/** Refuse a stdio server this deployment would never run, or one a non-admin adds. */
export async function assertMcpStdioCommand(
  command: string,
  actor: Actor,
  deps: Pick<RouterDeps, "env" | "prisma">,
): Promise<void> {
  const refusal = mcpStdioRefusal(command, mcpStdioPolicy(deps));
  if (refusal) throw new ORPCError("BAD_REQUEST", { message: refusal });
  await assertMcpStdioAdmin(actor, deps);
}

export async function assertMcpRemoteEndpoint(
  endpoint: string | null | undefined,
  deps: Pick<RouterDeps, "remoteConnectors" | "env">,
): Promise<void> {
  if (!endpoint) return;
  try {
    await assertSafeRemoteUrl(endpoint, deps.remoteConnectors?.resolveHostname, {
      allowPrivateEndpoint: mayUsePrivateEndpoint(deps),
    });
  } catch (error) {
    if (!isHostNotFound(error)) throw error;
    throw new ConnectionSetupError("Connector URL host could not be found", { cause: error });
  }
  assertNoMcpEndpointCredential(endpoint);
}

/** A stdio server gets its OAuth grant through `{{oauth.*}}` references in env
 * values and credential file templates, so they must name real fields and the
 * server must have a client to run the flow. A key is either a value or a file path. */
export function assertMcpOAuthTemplates(
  env: Record<string, string>,
  files: Record<string, string>,
  hasOAuthClient: boolean,
): void {
  for (const key of Object.keys(files)) {
    if (key in env) {
      throw new ORPCError("BAD_REQUEST", {
        message: `${key} is set as both an environment variable and a credential file`,
      });
    }
  }
  const sources = [
    ...Object.entries(env).map(([key, value]) => ({ label: `Environment variable ${key}`, value })),
    ...Object.entries(files).map(([key, value]) => ({ label: `Credential file ${key}`, value })),
  ];
  for (const { label, value } of sources) {
    const { fields, unknown } = mcpOAuthEnvReferences(value);
    if (unknown[0] !== undefined) {
      throw new ORPCError("BAD_REQUEST", {
        message: `${label} references unknown OAuth field {{oauth.${unknown[0]}}}`,
      });
    }
    if (fields[0] !== undefined && !hasOAuthClient) {
      throw new ORPCError("BAD_REQUEST", {
        message: `${label} uses {{oauth.${fields[0]}}}, which needs an OAuth client`,
      });
    }
  }
}

export function mcpAssignmentDto(row: {
  id: string;
  botId: string;
  serverId: string;
  allowAllTools: boolean;
  allowedTools: unknown;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    botId: row.botId,
    serverId: row.serverId,
    allowAllTools: row.allowAllTools,
    allowedTools: Array.isArray(row.allowedTools)
      ? row.allowedTools.filter((item): item is string => typeof item === "string")
      : [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mcpCredentialRecords(
  material: unknown,
): { headers: Record<string, string>; env: Record<string, string> } | null {
  const record = (value: unknown): Record<string, string> | null => {
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const entries = Object.entries(value);
    return entries.every(([, item]) => typeof item === "string")
      ? (Object.fromEntries(entries) as Record<string, string>)
      : null;
  };
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  const { headers, env } = material as { headers?: unknown; env?: unknown };
  const parsed = { headers: record(headers), env: record(env) };
  return parsed.headers && parsed.env ? { headers: parsed.headers, env: parsed.env } : null;
}

export function createMcpServers(deps: RouterDeps, mcpOAuth: McpOAuthBroker) {
  const mcpAwaitsOAuth = async (server: McpServerRow, actor: Actor, oauth: McpOAuthSummary) => {
    if (oauth.status === "connected") return false;
    const secret = server.secretId
      ? await deps.prisma.secret.findFirst({
          where: { id: server.secretId, ...serverSecretIn(actor) },
        })
      : null;
    const material: McpSecretMaterial = secret
      ? JSON.parse(await deps.secrets.load(secret.ciphertext, { recordId: secret.id }))
      : {};
    const needsGrant = [
      ...Object.values(material.env ?? {}),
      ...Object.values(material.files ?? {}),
    ].some((value) => mcpOAuthEnvReferences(value).fields.length > 0);
    return (
      needsGrant ||
      ((oauth.clientId !== null ||
        oauth.defaultClient ||
        !!mcpPresetForEndpoint(server.endpoint)?.directSignIn) &&
        !material.secret &&
        Object.keys(material.headers ?? {}).length === 0)
    );
  };
  const uncredentialedRemote = (server: McpServerRow, oauth: McpOAuthSummary): boolean => {
    if (server.transport === "stdio" || !server.endpoint) return false;
    const headerKeys =
      server.headers && typeof server.headers === "object" && !Array.isArray(server.headers)
        ? Object.keys(server.headers)
        : [];
    return (
      !oauth.hasBearerToken &&
      oauth.clientId === null &&
      !oauth.defaultClient &&
      oauth.status !== "connected" &&
      headerKeys.length === 0
    );
  };
  const probeMcpServer = async (
    server: McpServerRow,
    actor: Actor,
    options?: { recordHealth?: boolean; oauth?: McpOAuthSummary },
  ): Promise<McpServerProbe> => {
    if (!deps.mcp) {
      return { status: "error", message: "This server cannot be checked from here." };
    }
    try {
      const oauth = options?.oauth ?? (await mcpOAuth.summaryFor(server, actor));
      if (server.endpoint && uncredentialedRemote(server, oauth)) {
        const inspected = await mcpOAuth.inspectOAuthRequirements(server.endpoint);
        if (inspected.oauthClientRequired) {
          const required: McpServerHealthUpdate = {
            status: "error",
            message: MCP_DYNAMIC_REGISTRATION_UNSUPPORTED,
          };
          if (options?.recordHealth !== false) {
            await recordMcpServerHealth(deps.prisma, server.id, required, server.revision);
          }
          return required;
        }
      }
      const result = await deps.mcp.probe(server, {
        spaceId: actor.spaceId,
        userId: actor.userId,
        recordHealth: options?.recordHealth,
      });
      if (result.status === "ok" && options?.recordHealth !== false) {
        signalSpaceCapabilities(deps.events, actor.spaceId);
      }
      return result;
    } catch {
      getLogger().error("mcp server probe failed", { "mcp.server.id": server.id });
      const failed: McpServerHealthUpdate = {
        status: "error",
        message: "Could not check this MCP server",
      };
      if (options?.recordHealth !== false) {
        await recordMcpServerHealth(deps.prisma, server.id, failed, server.revision);
      }
      return failed;
    }
  };
  /**
   * Shows `installing` (stdio may have to download a package) and probes in the background.
   * Never throws; a probe problem must not fail the save.
   */
  const beginMcpProbe = async (
    row: McpServerRow,
    actor: Actor,
    oauth: McpOAuthSummary,
  ): Promise<McpServerRow> => {
    if (!deps.mcp || !row.enabled) return row;
    // A probe contacts the server, which a member may do only where the Space allows it.
    const allowed = await assertMcpConnectionAllowed(deps.prisma, actor, row).then(
      () => true,
      (error: unknown) => {
        if (error instanceof ToolNotAllowedError) return false;
        throw error;
      },
    );
    if (!allowed) return row;
    const shown = async (
      status: "unknown" | "installing",
      message: string | null,
    ): Promise<McpServerRow> => {
      const observedAt = new Date();
      const written = await recordMcpServerHealth(
        deps.prisma,
        row.id,
        { status, message, observedAt },
        row.revision,
      );
      if (!written) {
        const current = await bestEffort(
          "read current MCP health after a missed update",
          deps.prisma.mcpServer.findFirst({
            where: { id: row.id, revision: row.revision },
            select: {
              healthStatus: true,
              healthMessage: true,
              healthToolCount: true,
              healthCheckedAt: true,
            },
          }),
        );
        return current ? { ...row, ...current } : row;
      }
      return {
        ...row,
        healthStatus: status,
        healthMessage: message,
        healthToolCount: null,
        healthCheckedAt: observedAt,
      };
    };
    if (await mcpAwaitsOAuth(row, actor, oauth)) return shown("unknown", MCP_OAUTH_PENDING_MESSAGE);
    const display = row.transport === "stdio" ? await shown("installing", null) : row;
    void probeMcpServer(display, actor, { oauth });
    return display;
  };
  const prepareMcpServer = async (actor: Actor, input: McpServerConfigInput) => {
    await assertMcpRemoteEndpoint("endpoint" in input ? input.endpoint : null, deps);
    if (input.transport === "stdio") {
      await assertMcpStdioCommand(input.command, actor, deps);
      assertMcpOAuthTemplates(input.env, input.files ?? {}, Boolean(input.oauthClient));
      await assertMcpRemoteEndpoint(input.oauthClient?.authorizationServer, deps);
    }
    const secretPayload = buildMcpCredentialBlob(input);
    return secretPayload
      ? await deps.secrets.put(secretPayload, computerContext(actor, "mcp", "mcp.create"))
      : null;
  };
  const insertMcpServer = async (
    tx: Prisma.TransactionClient,
    actor: Actor,
    input: McpServerConfigInput,
    stored: Awaited<ReturnType<typeof prepareMcpServer>>,
    // What the user adds reaches all their spaces and agents; an import stays with its agent.
    // An organization's server reaches every member's agents in each of its Spaces.
    options: {
      everywhere?: boolean;
      allBots?: boolean;
      organizationId?: string;
      accountOfId?: string;
      /** Where an account is available: its parent's Spaces, in place of `everywhere`. */
      availability?: SpaceAvailability;
    } = {},
  ) => {
    const { organizationId } = options;
    if (!organizationId) await assertPersonalToolAllowed(tx, actor.spaceId, "mcp");
    const availability = organizationId
      ? null
      : (options.availability ?? (options.everywhere ? userAddedAvailability(actor) : null));
    const sharedSecret = Boolean(
      availability && (availability.allSpaces || availability.spaceIds.length > 1),
    );
    // An import keeps the agent's own copy; what a member adds by hand uses the organization's.
    if ((organizationId || availability) && "endpoint" in input)
      await assertNotInOrganization(tx, actor, input.endpoint);
    if (availability)
      await assertNameFreeWhereAvailable(tx, "mcpServer", actor, input.slug, availability);
    if (stored) {
      await tx.secret.create({
        data: {
          id: stored.id,
          ...(organizationId
            ? { organizationId, userId: null, spaceId: null }
            : { userId: actor.userId, spaceId: sharedSecret ? null : actor.spaceId }),
          kind: "mcp",
          ciphertext: stored.ciphertext,
        },
      });
    }
    const row = await tx.mcpServer.create({
      data: {
        ...(organizationId
          ? { organizationId, spaceId: null, userId: null, allSpaces: false, allBots: true }
          : {
              spaceId: actor.spaceId,
              userId: actor.userId,
              allSpaces: availability?.allSpaces ?? false,
              allBots: options.allBots ?? options.everywhere ?? false,
            }),
        slug: input.slug,
        name: input.name,
        description: input.description,
        transport: input.transport,
        endpoint: "endpoint" in input ? input.endpoint : null,
        command: "command" in input ? input.command : null,
        hasArgs: "args" in input && input.args.length > 0,
        env: ("env" in input
          ? Object.fromEntries(Object.keys(input.env).map((key) => [key, true]))
          : {}) as Prisma.InputJsonValue,
        files: Object.fromEntries(
          Object.keys("files" in input ? (input.files ?? {}) : {}).map((key) => [key, true]),
        ) as Prisma.InputJsonValue,
        headers: ("headers" in input
          ? Object.fromEntries(Object.keys(input.headers).map((key) => [key, true]))
          : {}) as Prisma.InputJsonValue,
        secretId: stored?.id,
        accountOfId: options.accountOfId ?? null,
        enabled: input.enabled,
        verbatimResults: input.verbatimResults,
      },
    });
    const further = (availability?.spaceIds ?? []).filter((spaceId) => spaceId !== actor.spaceId);
    if (further.length)
      await tx.mcpServerSpace.createMany({
        data: further.map((spaceId) => ({ serverId: row.id, spaceId, userId: actor.userId })),
      });
    return { ...row, availableIn: further.map((spaceId) => ({ spaceId })) };
  };
  const announceMcpServer = async (row: McpServerRow, actor: Actor) => {
    const oauth = await mcpOAuth.summaryFor(row, actor);
    return mcpServerDto(
      await beginMcpProbe(row, actor, oauth),
      oauth,
      await mcpViewer(deps.prisma, actor, deps.env.webOrigin),
    );
  };

  async function managedMcpServer(actor: Actor, id: string) {
    const server = await deps.prisma.mcpServer.findFirst({
      where: {
        id,
        ...personalOrManagedOrganizationItemIn(
          actor,
          await managedOrganizationId(deps.prisma, actor),
        ),
      },
    });
    if (server) await assertMcpConnectionAllowed(deps.prisma, actor, server);
    return server;
  }

  async function listMcpPermissionTools(actor: Actor, id: string) {
    const server = await managedMcpServer(actor, id);
    if (!server) throw new ClientError("NOT_FOUND", "Resource not found");
    if (await mcpAwaitsOAuth(server, actor, await mcpOAuth.summaryFor(server, actor))) {
      throw new ClientError("CONFLICT", MCP_OAUTH_PENDING_MESSAGE);
    }
    const probe = await probeMcpServer(server, actor, { recordHealth: false });
    if (
      server.organizationId &&
      (await managedOrganizationId(deps.prisma, actor)) !== server.organizationId
    ) {
      throw new ClientError("NOT_FOUND", "Resource not found");
    }
    if (!probe.tools) {
      // The server failing to start or list is its own state, already in the message.
      markExpectedFailure();
      throw new ClientError(
        "SERVICE_UNAVAILABLE",
        probe.message ?? "Could not check this MCP server",
      );
    }
    return probe.tools;
  }

  async function saveOrganizationTools(
    actor: Actor,
    input: RpcInput<"mcp/servers/organizationTools">,
  ) {
    const organizationId = await deps.prisma.$transaction(async (tx) => {
      const organizationId = await lockManagedOrganization(tx, actor);
      if (!organizationId) throw new OrganizationAdminRequiredError();
      const [server] = await tx.mcpServer.updateManyAndReturn({
        select: { healthStatus: true },
        where: { id: input.id, organizationId, revision: input.expectedRevision },
        data: {
          organizationTools: input.tools === null ? Prisma.DbNull : [...new Set(input.tools)],
          revision: { increment: 1 },
        },
      });
      if (!server)
        throw new ClientError("CONFLICT", "This server changed. Reopen it to edit tool access.");
      // The in-flight install can only publish its result against the previous revision.
      if (server.healthStatus === "installing")
        await writeMcpServerHealth(tx, { id: input.id }, { status: "unknown" });
      return organizationId;
    });
    signalCapabilitiesChange(deps.prisma, deps.events, actor.spaceId, organizationId);
    return { ok: true as const };
  }

  async function listMcpServers(actor: Actor) {
    const rows = await deps.prisma.mcpServer.findMany({
      where: mcpServerIn(actor),
      include: { availableIn: AVAILABILITY_SELECT },
      orderBy: [{ name: "asc" }, { createdAt: "asc" }],
    });
    const viewer = await mcpViewer(deps.prisma, actor, deps.env.webOrigin);
    // Settings still lists blocked personal servers. A catalog Add must pick the same
    // eligible server as connectServer, even when there is also a shared connection.
    const personal = rows
      .filter((row) => !row.organizationId && mcpPresetForEndpoint(row.endpoint)?.directSignIn)
      .map((row) => row.id);
    const blocked = personal.length
      ? await deps.prisma.mcpServer.findMany({
          where: {
            id: { in: personal },
            NOT: organizationMcpServerWhere(actor.spaceId),
          },
          select: { id: true },
        })
      : [];
    const blockedIds = new Set(blocked.map((row) => row.id));
    const secretIds = rows.flatMap((row) => (row.secretId ? [row.secretId] : []));
    const secrets = secretIds.length
      ? await deps.prisma.secret.findMany({
          where: {
            id: { in: secretIds },
            ...serverSecretIn(actor),
          },
          select: { id: true, ciphertext: true },
        })
      : [];
    const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
    return filterValidMcpServerDtos(
      await Promise.all(
        rows.map(async (row) => {
          const server = mcpServerDto(
            row,
            await mcpOAuth.summaryForCiphertext(
              row.secretId ? ciphertextById.get(row.secretId) : undefined,
              row.secretId ?? undefined,
              row.endpoint,
            ),
            viewer,
          );
          if (blockedIds.has(row.id)) server.blockedByOrganization = true;
          return server;
        }),
      ),
    );
  }

  return {
    listMcpServers,
    managedMcpServer,
    listMcpPermissionTools,
    saveOrganizationTools,
    mcpAwaitsOAuth,
    probeMcpServer,
    beginMcpProbe,
    removeMcpServersInTransaction,
    prepareMcpServer,
    insertMcpServer,
    announceMcpServer,
  };
}

export async function mcpViewer(
  prisma: RouterDeps["prisma"],
  actor: Pick<Actor, "spaceId" | "userId">,
  webOrigin: string,
): Promise<McpViewer> {
  return {
    spaceId: actor.spaceId,
    managedOrganizationId: await managedOrganizationId(prisma, actor),
    oauthRedirectUri: mcpOAuthCallbackUri(webOrigin),
  };
}

/** The organization already shares a server at this address, so adding another is refused. */
export async function assertNotInOrganization(
  db: Pick<Prisma.TransactionClient, "mcpServer">,
  actor: Pick<Actor, "spaceId" | "userId">,
  endpoint: string,
  exceptId?: string,
): Promise<void> {
  if (await organizationServerAt(db, actor, endpoint, exceptId))
    throw new ClientError(
      "CONFLICT",
      "Your organization already added this MCP server.",
      MCP_SERVER_IN_ORGANIZATION,
    );
}

function isHostNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOTFOUND" || code === "ENODATA";
}
