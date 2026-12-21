import {
  OAuthError,
  ServerError,
  TemporarilyUnavailableError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { McpRoutineEvent, RoutineWatch } from "@rakazo/contracts";
import {
  ConnectionSetupError,
  isLocalhostOrLoopbackIp,
  McpEventArgumentFieldSchema,
  McpRoutineEventTypeSchema,
} from "@rakazo/contracts";
import { cancelResponseBody, deadlineSignal, isConnectionFailure, withAbort } from "@rakazo/core";
import type { McpServer, Prisma, PrismaClient } from "@rakazo/db";
import { mcpServerIn, serverSecretIn, usableMcpServerIn } from "@rakazo/db";
import type { z } from "zod";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { isEgressRefused } from "../../network/network-address.js";
import { isPermanentDecryptFailure } from "../../secrets/secrets.js";
import { closeMcpResource } from "../mcp-close.js";
import { mcpArgumentHeaders, mcpHeaderParams } from "../mcp-param-headers.js";
import { McpResponseTooLargeError } from "../mcp-response-limit.js";
import { secureFetch } from "../mcp-transport.js";
import type { McpOAuthBroker, OAuthMaterial } from "../oauth/mcp-oauth.js";
import {
  McpOAuthServerMismatchError,
  McpOAuthStoreError,
  McpReauthorizationRequiredError,
} from "../oauth/mcp-oauth-errors.js";
import { mcpBearerHeader, oauthMaterialSecrets } from "../oauth/mcp-oauth-secrets.js";
import type { RemoteTransportDependencies } from "../remote-mcp.js";
import { ConnectorRedirectError, RemoteRequestSentError } from "../remote-mcp.js";
import {
  EventProtocol,
  eventList,
  eventPoll,
  MAX_EVENTS_PER_POLL,
  McpEventRequestError,
} from "./event-protocol.js";

export { McpEventRequestError } from "./event-protocol.js";

type Scope = { spaceId: string; userId: string; botId: string };
type ServerDb = Pick<Prisma.TransactionClient, "bot" | "mcpServer" | "spacePolicy">;
type EventType = z.infer<typeof eventList>["events"][number];
type EventState = { revision: number; cursor: string | null };
const TIMEOUT_MS = 20_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_REPLAY_AGE_MS = 2 * DAY_MS;

async function availableServers(
  db: ServerDb,
  scope: Scope,
  checkPolicy = true,
): Promise<Prisma.McpServerWhereInput> {
  const assignment = { botId: scope.botId, spaceId: scope.spaceId, userId: scope.userId };
  return {
    transport: "streamable_http",
    AND: [
      checkPolicy ? await usableMcpServerIn(db, scope) : { enabled: true, ...mcpServerIn(scope) },
      { OR: [{ allBots: true }, { assignments: { some: assignment } }] },
    ],
  };
}

function botInScope(db: ServerDb, scope: Scope) {
  return db.bot.findFirst({
    where: {
      id: scope.botId,
      spaceId: scope.spaceId,
      archivedAt: null,
      space: { deletingAt: null, memberships: { some: { userId: scope.userId } } },
    },
    select: { id: true },
  });
}

async function pollTypes(client: EventProtocol): Promise<EventType[]> {
  if (!(await client.discover())) return [];
  const types = new Map<string, EventType>();
  let cursor: string | undefined;
  // Keep discovery bounded even if the remote server repeats a page or cursor.
  for (let page = 0; page < 10; page++) {
    const result = eventList.safeParse(await client.send("events/list", { cursor }));
    if (!result.success)
      throw new McpEventRequestError("The MCP server returned an invalid event list.");
    for (const type of result.data.events) {
      if (type.delivery.includes("poll") && mcpHeaderParams(type.inputSchema)) {
        types.set(type.name, type);
      }
    }
    cursor = result.data.nextCursor;
    if (!cursor) return [...types.values()];
  }
  throw new McpEventRequestError("The MCP server returned too many event pages.");
}

function acceptsArguments(schema: EventType["inputSchema"], argumentNames: string[]) {
  return Boolean(
    argumentNames.length ||
      Object.keys(schema.patternProperties ?? {}).length ||
      schema.additionalProperties === true ||
      typeof schema.additionalProperties === "object" ||
      (!schema.properties && schema.additionalProperties !== false),
  );
}

function argumentFields(properties: EventType["inputSchema"]["properties"]) {
  return Object.entries(properties ?? {})
    .slice(0, 20)
    .flatMap(([name, schema]) => {
      if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
      const { type, title, description, enum: choices } = schema as Record<string, unknown>;
      // Keep complex choices in the JSON editor so a field never rewrites their values.
      if (choices !== undefined && type !== "string") return [];
      const field = McpEventArgumentFieldSchema.safeParse({
        name,
        type,
        title,
        description,
        choices,
      });
      return field.success ? [field.data] : [];
    });
}

export async function validateMcpRoutineEvent(
  deps: { mcpEvents?: Pick<McpEventClient, "validate"> },
  scope: Scope,
  watch: RoutineWatch,
): Promise<void> {
  if (!watch.mcpEvent || !deps.mcpEvents) {
    throw new McpEventRequestError("MCP events are unavailable.");
  }
  return deps.mcpEvents.validate(scope, watch.mcpEvent);
}

export class McpEventClient {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly oauth: McpOAuthBroker,
    private readonly network?: RemoteTransportDependencies,
    private readonly allowPrivateEndpoint?: boolean,
  ) {}

  async servers(scope: Scope) {
    if (!(await botInScope(this.prisma, scope))) return [];
    return this.prisma.mcpServer.findMany({
      where: await availableServers(this.prisma, scope),
      select: { id: true, name: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
  }

  async types(scope: Scope, serverId: string) {
    const server = await this.requireServer(scope, serverId);
    return this.withProtocol(server, scope, async (client, secrets) => {
      const types = await pollTypes(client);
      const catalog = types.map(({ name, title, inputSchema }) => {
        const argumentNames = Object.keys(inputSchema.properties ?? {});
        return {
          name,
          title,
          argumentNames,
          requiredArguments: inputSchema.required ?? [],
          argumentFields: argumentFields(inputSchema.properties),
          acceptsArguments:
            Boolean(inputSchema.required?.length) || acceptsArguments(inputSchema, argumentNames),
        };
      });
      const redacted = McpRoutineEventTypeSchema.array().safeParse(
        redactConnectorPayload(catalog, secrets()),
      );
      if (!redacted.success)
        throw new McpEventRequestError("The MCP event catalog could not be read.");
      return redacted.data;
    });
  }

  async schema(scope: Scope, serverId: string, name: string) {
    const server = await this.requireServer(scope, serverId);
    return this.withProtocol(server, scope, async (client, secrets) => {
      const type = (await pollTypes(client)).find((event) => event.name === name);
      if (!type) throw new McpEventRequestError("This MCP event does not support polling.");
      return redactConnectorPayload(type.inputSchema, secrets());
    });
  }

  async validate(scope: Scope, event: McpRoutineEvent) {
    // The server owns the argument schema, including nested fields and custom constraints.
    // A poll without a cursor validates it without creating a server-side subscription.
    await this.poll(scope, event);
  }

  async poll(scope: Scope, event: McpRoutineEvent, previous?: EventState) {
    const server = await this.requireServer(scope, event.serverId);
    const cursor = previous?.revision === server.revision ? previous.cursor : null;
    return this.withProtocol(server, scope, async (client, secrets) => {
      const headers = await this.pollHeaders(client, event);
      const parsed = eventPoll.safeParse(
        await client.send(
          "events/poll",
          {
            name: event.name,
            arguments: event.arguments,
            cursor,
            maxEvents: MAX_EVENTS_PER_POLL,
            maxAgeMs: MAX_REPLAY_AGE_MS,
          },
          headers,
        ),
      );
      if (!parsed.success || parsed.data.events.some((value) => value.name !== event.name)) {
        throw new McpEventRequestError("The MCP server returned an invalid event batch.");
      }
      const result = parsed.data;
      const credentialValues = secrets();
      return {
        revision: server.revision,
        cursor: result.cursor ?? null,
        truncated: cursor !== null && result.truncated === true,
        nextPollMs: result.hasMore ? 0 : Math.min(result.nextPollMs ?? 0, DAY_MS),
        events: result.events.map(({ eventId, timestamp, data }) => ({
          eventId,
          timestamp,
          // Keep opaque ids and cursors intact internally. Only redacted data enters the task.
          data: JSON.stringify(redactConnectorPayload(data, credentialValues)),
        })),
      };
    });
  }

  /** Hold the configuration, assignment, and organization access until the run commits. */
  async stillAuthorized(
    tx: ServerDb & Pick<Prisma.TransactionClient, "$queryRaw">,
    scope: Scope,
    serverId: string,
    revision: number,
  ) {
    const [server] = await tx.$queryRaw<Array<Pick<McpServer, "allBots" | "organizationId">>>`
      SELECT "allBots", "organizationId" FROM "mcp_servers"
      WHERE id = ${serverId} AND revision = ${revision}
      FOR SHARE
    `;
    if (!server) return false;
    if (!server.allBots) {
      const [assignment] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "bot_mcp_servers"
        WHERE "serverId" = ${serverId} AND "botId" = ${scope.botId}
          AND "spaceId" = ${scope.spaceId} AND "userId" = ${scope.userId}
        FOR SHARE
      `;
      if (!assignment) return false;
    }
    if (server.organizationId) {
      const [member] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "member"
        WHERE "organizationId" = ${server.organizationId} AND "userId" = ${scope.userId}
        FOR SHARE
      `;
      if (!member) return false;
    }
    if (!(await botInScope(tx, scope))) return false;
    return Boolean(
      await tx.mcpServer.findFirst({
        where: { ...(await availableServers(tx, scope)), id: serverId, revision },
        select: { id: true },
      }),
    );
  }

  private async requireServer(scope: Scope, serverId: string) {
    if (!(await botInScope(this.prisma, scope)))
      throw new McpEventRequestError("This MCP server is unavailable to the bot.");
    const server = await this.prisma.mcpServer.findFirst({
      where: { ...(await availableServers(this.prisma, scope)), id: serverId },
    });
    if (!server?.endpoint) {
      // A policy change pauses polling without discarding the watch or contacting the server.
      const blocked = await this.prisma.mcpServer.findFirst({
        where: {
          ...(await availableServers(this.prisma, scope, false)),
          id: serverId,
          endpoint: { not: null },
        },
        select: { id: true },
      });
      throw new McpEventRequestError(
        "This MCP server is unavailable to the bot.",
        Boolean(blocked),
      );
    }
    return { ...server, endpoint: server.endpoint };
  }

  private async pollHeaders(client: EventProtocol, event: McpRoutineEvent) {
    const args = event.arguments;
    const type = (await pollTypes(client)).find(({ name }) => name === event.name);
    if (!type) throw new McpEventRequestError("This MCP event does not support polling.");
    if (type.inputSchema.required?.some((name) => !Object.hasOwn(args, name))) {
      throw new McpEventRequestError("Fill in the required MCP event arguments.");
    }
    const headers = mcpArgumentHeaders(mcpHeaderParams(type.inputSchema) ?? [], args);
    if (!headers) throw new McpEventRequestError("Check the MCP event arguments.");
    return headers;
  }

  private async withProtocol<T>(
    server: McpServer & { endpoint: string },
    scope: Scope,
    use: (client: EventProtocol, secretValues: () => string[]) => Promise<T>,
  ): Promise<T> {
    const signal = deadlineSignal(TIMEOUT_MS);
    const endpoint = new URL(server.endpoint);
    const localHttp = endpoint.protocol === "http:" && isLocalhostOrLoopbackIp(endpoint.hostname);
    const secret = server.secretId
      ? await this.prisma.secret.findFirst({
          where: { id: server.secretId, ...serverSecretIn(scope) },
        })
      : null;
    if (server.secretId && !secret) {
      throw new McpEventRequestError("The MCP server connection changed. Try again.", true);
    }
    let material: OAuthMaterial = {};
    if (secret) {
      try {
        material = JSON.parse(
          await this.secrets.load(secret.ciphertext, { recordId: secret.id, signal }),
        );
      } catch (error) {
        if (error instanceof SyntaxError || isPermanentDecryptFailure(error)) {
          throw new McpEventRequestError("Reconnect the MCP server to receive events.");
        }
        throw error;
      }
    }
    const oauth =
      !localHttp || this.allowPrivateEndpoint === true
        ? await this.oauth.providerFor(server, scope, { material, secretId: secret?.id })
        : undefined;
    const configured = new Headers(material.headers);
    const reserved = ["accept", "content-type", "mcp-protocol-version", "mcp-method", "mcp-name"];
    for (const name of [...configured.keys()]) {
      if (reserved.includes(name) || name.startsWith("mcp-param-")) configured.delete(name);
    }
    if (material.secret) {
      configured.set("authorization", mcpBearerHeader(material.secret));
    }
    const sentTokens = new Set<string>();
    const secretValues = () => [
      ...oauthMaterialSecrets(material),
      ...this.oauth.defaultClientSecrets(),
      ...sentTokens,
    ];
    const fetch = secureFetch(
      endpoint,
      {
        allowHttpLocalhost: localHttp,
        allowLocalHttpCredentials: localHttp,
        allowPrivateEndpoint: this.allowPrivateEndpoint,
        publicHttpOrigin:
          endpoint.protocol === "http:" && !oauth && ![...configured.keys()].length
            ? endpoint.origin
            : undefined,
      },
      { allowedHeaders: [...configured.keys()] },
      this.network,
    );
    const client = new EventProtocol(async (headers, body) => {
      const send = async () => {
        const requestHeaders = new Headers(configured);
        if (oauth && !requestHeaders.has("authorization")) {
          const tokens = await oauth.tokens({ allowStale: false });
          if (!tokens) throw new McpReauthorizationRequiredError(server.id);
          sentTokens.add(tokens.access_token);
          requestHeaders.set("authorization", `Bearer ${tokens.access_token}`);
        }
        for (const [name, value] of Object.entries(headers)) requestHeaders.set(name, value);
        return fetch(endpoint, { method: "POST", headers: requestHeaders, body, signal });
      };
      const response = await send();
      if (response.status !== 401 || !oauth || configured.has("authorization")) return response;
      cancelResponseBody(response);
      await oauth.replaceRejectedToken();
      return send();
    }, signal);
    try {
      return await withAbort(use(client, secretValues), signal);
    } catch (error) {
      if (error instanceof McpEventRequestError) throw error;
      if (error instanceof ConnectorRedirectError) {
        throw new McpEventRequestError("Configure the final MCP server URL to receive events.");
      }
      if (isEgressRefused(error) || error instanceof ConnectionSetupError)
        throw new McpEventRequestError("This MCP server cannot be reached.");
      if (error instanceof McpResponseTooLargeError) {
        throw new McpEventRequestError("MCP event response is too large.");
      }
      if (
        isConnectionFailure(error) ||
        error instanceof RemoteRequestSentError ||
        error instanceof ServerError ||
        error instanceof TemporarilyUnavailableError ||
        error instanceof TooManyRequestsError
      ) {
        throw new McpEventRequestError("Could not read MCP events.", true);
      }
      if (
        error instanceof McpReauthorizationRequiredError ||
        error instanceof McpOAuthServerMismatchError ||
        error instanceof OAuthError
      ) {
        throw new McpEventRequestError("Reconnect the MCP server to receive events.");
      }
      throw error;
    } finally {
      await closeMcpResource(() => fetch.close());
    }
  }
}

/** Worker callers retry a passing outage without exposing provider response data. */
export function isMcpEventRetryable(error: unknown) {
  return (
    error instanceof SecretStoreUnavailableError ||
    (error instanceof McpOAuthStoreError && error.cause instanceof SecretStoreUnavailableError) ||
    (error instanceof McpEventRequestError && error.retryable)
  );
}

export function mcpEventToolError(error: unknown): string {
  if (isMcpEventRetryable(error)) return "Could not read MCP events. Try again.";
  if (error instanceof McpEventRequestError) return error.message;
  throw error;
}
