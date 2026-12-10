import { createHash, randomBytes } from "node:crypto";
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
  McpRoutineEventSchema,
  McpRoutineEventTypeSchema,
  RoutineWatchSchema,
} from "@rakazo/contracts";
import { cancelResponseBody, deadlineSignal, isConnectionFailure, withAbort } from "@rakazo/core";
import type { McpEventSubscription, McpServer, Prisma, PrismaClient } from "@rakazo/db";
import { isUniqueViolation, readJsonColumn, serverSecretIn, usableMcpServerIn } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { z } from "zod";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { isEgressRefused } from "../../network/network-address.js";
import { stableStringify } from "../../routines/routine-watch-reading.js";
import { persistPreparedSecret } from "../../secrets/secret-persistence.js";
import { isPermanentDecryptFailure } from "../../secrets/secrets.js";
import { closeMcpResource } from "../mcp-close.js";
import type { McpOAuthBroker, OAuthMaterial } from "../mcp-oauth.js";
import {
  McpOAuthServerMismatchError,
  McpOAuthStoreError,
  McpReauthorizationRequiredError,
} from "../mcp-oauth-errors.js";
import { oauthMaterialSecrets } from "../mcp-oauth-secrets.js";
import { McpResponseTooLargeError } from "../mcp-response-limit.js";
import { secureFetch } from "../mcp-transport.js";
import type { RemoteTransportDependencies } from "../remote-mcp.js";
import { ConnectorRedirectError, RemoteRequestSentError } from "../remote-mcp.js";
import { eventArgumentHeaders, eventHeaderParams } from "./event-headers.js";
import {
  EventProtocol,
  eventList,
  eventPoll,
  eventSubscription,
  MAX_EVENTS_PER_POLL,
  McpEventRequestError,
} from "./event-protocol.js";
import type { McpInstallSource } from "./event-sources.js";
import {
  availableInstalls,
  installConnection,
  installIdOf,
  installRevision,
  installSourceId,
  installStillAuthorized,
} from "./event-sources.js";

export { eventDelivery, eventVerification, McpEventRequestError } from "./event-protocol.js";

type Scope = { spaceId: string; userId: string; botId: string };
type ServerDb = Pick<
  Prisma.TransactionClient,
  "bot" | "mcpServer" | "spacePolicy" | "capabilityInstall"
>;
/** Where events come from: an MCP server row, or a remote MCP app with its own connection. */
type EventSource =
  | (McpServer & { endpoint: string; install?: undefined })
  | { id: string; revision: number; endpoint: string; install: McpInstallSource };
type EventType = z.infer<typeof eventList>["events"][number];
type EventState = { revision: number; cursor: string | null };
type Delivery = "poll" | "webhook";
type RoutineScope = Scope & { id: string };
/** A routine check's result: pushed events wait in the buffer until `renewAt`, or a poll's batch. */
export type McpWatchCheck =
  | { mode: "webhook"; revision: number; renewAt: Date }
  | { mode: "poll"; poll: Awaited<ReturnType<McpEventClient["poll"]>> };
const TIMEOUT_MS = 20_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_REPLAY_AGE_MS = 2 * DAY_MS;
/** How long a webhook subscription is asked to live; renewal comes well before it ends. */
const SUBSCRIPTION_TTL_MS = 3 * DAY_MS;
const MAX_SUBSCRIPTION_TTL_MS = 30 * DAY_MS;
/** A subscription is renewed this long before it ends, or a quarter of its life for a short one. */
const RENEW_MARGIN_MS = 6 * HOUR_MS;
/** After a failed subscribe the event is polled, and pushing is tried again this much later. */
const SUBSCRIBE_RETRY_MS = HOUR_MS;
/** Events waiting for the routine's check; past this, a sender is asked to retry later. */
export const MAX_PENDING_DELIVERIES = 50;
export const MCP_EVENT_WEBHOOK_SECRET_KIND = "mcp_event_webhook";
const NOT_SUBSCRIBED = "This MCP event subscription is no longer available.";
const SUBSCRIBING = "Another check is subscribing to this MCP event.";

/** How a seen event is remembered: its id hashed, as the watch state and deliveries store it. */
export function mcpEventHash(eventId: string) {
  return createHash("sha256").update(eventId).digest("base64url");
}

/** The inbound path a subscription's events are posted to. */
function mcpEventDeliveryPath(subscriptionId: string) {
  return `/api/v1/mcp-events/${encodeURIComponent(subscriptionId)}`;
}

/** Whether a subscription was made for this routine owner's current watch. */
export function subscriptionMatches(
  subscription: Pick<
    McpEventSubscription,
    "serverId" | "eventName" | "eventArguments" | "userId" | "botId" | "spaceId"
  >,
  scope: Scope,
  event: McpRoutineEvent,
) {
  return (
    subscription.serverId === event.serverId &&
    subscription.eventName === event.name &&
    subscription.userId === scope.userId &&
    subscription.botId === scope.botId &&
    subscription.spaceId === scope.spaceId &&
    stableStringify(subscription.eventArguments) === stableStringify(event.arguments)
  );
}

/** When to renew a subscription that ends at `refreshBefore` and was last renewed at `renewed`. */
function subscriptionRenewAt(refreshBefore: Date, renewed: Date): Date {
  const life = Math.max(0, refreshBefore.getTime() - renewed.getTime());
  return new Date(refreshBefore.getTime() - Math.min(RENEW_MARGIN_MS, life / 4));
}

function refreshDate(value: string | number | undefined, now: Date): Date {
  const latest = now.getTime() + MAX_SUBSCRIPTION_TTL_MS;
  const parsed = value === undefined ? Number.NaN : new Date(value).getTime();
  // A missing or past expiry is read as the TTL asked for, never as longer than the protocol allows.
  const at =
    Number.isFinite(parsed) && parsed > now.getTime()
      ? parsed
      : now.getTime() + SUBSCRIPTION_TTL_MS;
  return new Date(Math.min(at, latest));
}

/** The HMAC key of a `whsec_` secret: its base64 part decoded, per Standard Webhooks. */
export function webhookSigningKey(secret: string): Buffer | null {
  if (!secret.startsWith("whsec_")) return null;
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  return key.byteLength >= 16 ? key : null;
}

async function availableServers(db: ServerDb, scope: Scope): Promise<Prisma.McpServerWhereInput> {
  const assignment = { botId: scope.botId, spaceId: scope.spaceId, userId: scope.userId };
  return {
    transport: "streamable_http",
    AND: [
      await usableMcpServerIn(db, scope),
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

async function eventTypes(client: EventProtocol, deliveries: Delivery[]): Promise<EventType[]> {
  if (!(await client.discover())) return [];
  const types = new Map<string, EventType>();
  let cursor: string | undefined;
  // Keep discovery bounded even if the remote server repeats a page or cursor.
  for (let page = 0; page < 10; page++) {
    const result = eventList.safeParse(await client.send("events/list", { cursor }));
    if (!result.success)
      throw new McpEventRequestError("The MCP server returned an invalid event list.");
    for (const type of result.data.events) {
      if (
        deliveries.some((delivery) => type.delivery.includes(delivery)) &&
        eventHeaderParams(type.inputSchema)
      ) {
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
        type: type ?? alternativesType(schema as Record<string, unknown>),
        title,
        description,
        choices,
      });
      return field.success ? [field.data] : [];
    });
}

/**
 * The one type every `anyOf`/`oneOf` alternative shares, such as an id that is an email address
 * or a UUID: a plain text field fits it, and the server still checks the value against each.
 */
function alternativesType(schema: Record<string, unknown>) {
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (!Array.isArray(alternatives) || !alternatives.length) return undefined;
  const types = new Set(
    alternatives.map((alternative) =>
      alternative && typeof alternative === "object" && !("enum" in alternative)
        ? (alternative as Record<string, unknown>).type
        : undefined,
    ),
  );
  const [only] = types;
  return types.size === 1 && typeof only === "string" ? only : undefined;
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
    /** The public HTTPS origin of the inbound listener; without one, events are only polled. */
    private readonly deliveryOrigin?: string,
  ) {}

  /** Webhook delivery needs a public address for the server to post to. */
  private deliveries(): Delivery[] {
    return this.deliveryOrigin ? ["webhook", "poll"] : ["poll"];
  }

  private unsupported() {
    return new McpEventRequestError(
      this.deliveryOrigin
        ? "This MCP event cannot be watched."
        : "This MCP event does not support polling.",
    );
  }

  /** The MCP servers and remote MCP apps the bot can watch, by the id a watch names them with. */
  async servers(scope: Scope) {
    if (!(await botInScope(this.prisma, scope))) return [];
    const [servers, installs] = await Promise.all([
      this.prisma.mcpServer.findMany({
        where: await availableServers(this.prisma, scope),
        select: { id: true, name: true },
      }),
      this.prisma.capabilityInstall.findMany({
        where: availableInstalls(scope),
        select: { id: true, name: true },
      }),
    ]);
    return [
      ...servers,
      ...installs.map(({ id, name }) => ({ id: installSourceId(id), name })),
    ].sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async types(scope: Scope, serverId: string) {
    const server = await this.requireServer(scope, serverId);
    return this.withProtocol(server, scope, async (client, secrets) => {
      const types = await eventTypes(client, this.deliveries());
      const catalog = types.map(({ name, title, inputSchema, delivery }) => {
        const argumentNames = Object.keys(inputSchema.properties ?? {});
        return {
          name,
          title,
          argumentNames,
          requiredArguments: inputSchema.required ?? [],
          argumentFields: argumentFields(inputSchema.properties),
          acceptsArguments:
            Boolean(inputSchema.required?.length) || acceptsArguments(inputSchema, argumentNames),
          ...(this.deliveryOrigin && delivery.includes("webhook") ? { instant: true } : {}),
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
      const type = (await eventTypes(client, this.deliveries())).find(
        (event) => event.name === name,
      );
      if (!type) throw this.unsupported();
      return redactConnectorPayload(type.inputSchema, secrets());
    });
  }

  async validate(scope: Scope, event: McpRoutineEvent) {
    const server = await this.requireServer(scope, event.serverId);
    await this.withProtocol(server, scope, async (client) => {
      const { type, headers } = await this.watchedType(client, event, this.deliveries());
      // The server owns the argument schema, including nested fields and custom constraints.
      // A poll without a cursor validates it without creating a server-side subscription. A
      // push-only event is checked against its schema here and by the server when it subscribes.
      if (type.delivery.includes("poll")) await this.sendPoll(client, event, null, headers);
    });
  }

  async poll(scope: Scope, event: McpRoutineEvent, previous?: EventState) {
    const server = await this.requireServer(scope, event.serverId);
    return this.withProtocol(server, scope, async (client, secrets) => {
      const { headers } = await this.watchedType(client, event, ["poll"]);
      return this.pollWith(client, secrets, event, server.revision, previous, headers);
    });
  }

  private async pollWith(
    client: EventProtocol,
    secrets: () => string[],
    event: McpRoutineEvent,
    revision: number,
    previous: EventState | undefined,
    headers: Record<string, string>,
  ) {
    const cursor = previous?.revision === revision ? previous.cursor : null;
    const result = await this.sendPoll(client, event, cursor, headers);
    const credentialValues = secrets();
    return {
      revision,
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
  }

  private async sendPoll(
    client: EventProtocol,
    event: McpRoutineEvent,
    cursor: string | null,
    headers: Record<string, string>,
  ) {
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
    return parsed.data;
  }

  /**
   * One check of a routine's MCP event, in one protocol session. An event the server pushes is
   * subscribed to on the first check, renewed before the server's `refreshBefore`, and replaced
   * when the watch, its owner or the server's settings change; a check between renewals reads no
   * network. Otherwise, or while a failed subscribe backs off, the event is polled, as it is where
   * this deployment has no public address.
   */
  async watch(
    routine: RoutineScope,
    event: McpRoutineEvent,
    previous: EventState | undefined,
    now = new Date(),
  ): Promise<McpWatchCheck> {
    const existing = await this.prisma.mcpEventSubscription.findUnique({
      where: { routineId: routine.id },
    });
    const matching = existing && subscriptionMatches(existing, routine, event) ? existing : null;
    if (existing && !matching) await this.release(existing);
    const server = await this.requireServer(routine, event.serverId);
    if (
      matching?.refreshBefore &&
      !matching.retryAt &&
      matching.serverRevision === server.revision &&
      subscriptionRenewAt(matching.refreshBefore, matching.updatedAt) > now
    ) {
      const renewAt = subscriptionRenewAt(matching.refreshBefore, matching.updatedAt);
      return { mode: "webhook", revision: server.revision, renewAt };
    }
    const origin = this.deliveryOrigin;
    let current = matching;
    if (current && !origin) {
      await this.release(current);
      current = null;
    }
    const backingOff = Boolean(current?.retryAt && current.retryAt > now);
    const { check, pushed } = await this.withProtocol(
      server,
      routine,
      async (client, secrets): Promise<{ check: McpWatchCheck; pushed: boolean }> => {
        const { type, headers } = await this.watchedType(client, event, this.deliveries());
        const pushed = Boolean(origin && type.delivery.includes("webhook"));
        const pollable = type.delivery.includes("poll");
        if (origin && pushed && !backingOff) {
          try {
            const renewAt = await this.subscribe(client, routine, event, current, headers, {
              origin,
              revision: server.revision,
              now,
            });
            return { check: { mode: "webhook", revision: server.revision, renewAt }, pushed };
          } catch (error) {
            if (
              !pollable ||
              (error instanceof McpEventRequestError && error.message === SUBSCRIBING)
            )
              throw error;
            // Polling still works; push is tried again once the back-off ends.
            await this.prisma.mcpEventSubscription.updateMany({
              where: { routineId: routine.id },
              data: { retryAt: new Date(now.getTime() + SUBSCRIBE_RETRY_MS) },
            });
            getLogger().warn("mcp.events.subscribe_failed", {
              routineId: routine.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        const poll = await this.pollWith(
          client,
          secrets,
          event,
          server.revision,
          previous,
          headers,
        );
        return { check: { mode: "poll", poll }, pushed };
      },
    );
    // The server stopped pushing this event: drop the subscription and poll instead.
    if (!pushed && current) await this.release(current);
    return check;
  }

  /** Subscribes or renews, and returns when to renew next. */
  private async subscribe(
    client: EventProtocol,
    routine: RoutineScope,
    event: McpRoutineEvent,
    current: McpEventSubscription | null,
    headers: Record<string, string>,
    at: { origin: string; revision: number; now: Date },
  ) {
    const subscription = current ?? (await this.createSubscription(routine, event, at.revision));
    const secret = await this.subscriptionSecret(subscription);
    const parsed = eventSubscription.safeParse(
      await client.send(
        "events/subscribe",
        {
          name: event.name,
          arguments: event.arguments,
          delivery: {
            mode: "webhook",
            url: new URL(mcpEventDeliveryPath(subscription.id), at.origin).href,
            secret,
          },
          cursor: null,
          ttlMs: SUBSCRIPTION_TTL_MS,
        },
        headers,
      ),
    );
    if (!parsed.success)
      throw new McpEventRequestError("The MCP server returned an invalid subscription.");
    const refreshBefore = refreshDate(parsed.data.refreshBefore, at.now);
    const saved = await this.prisma.mcpEventSubscription.updateMany({
      where: { id: subscription.id, routineId: routine.id },
      data: {
        remoteId: parsed.data.id ?? subscription.remoteId,
        refreshBefore,
        retryAt: null,
        serverRevision: at.revision,
        updatedAt: at.now,
      },
    });
    if (saved.count !== 1) throw new McpEventRequestError(NOT_SUBSCRIBED, true);
    return subscriptionRenewAt(refreshBefore, at.now);
  }

  /** Events delivered to the routine's subscription, oldest first. */
  pendingDeliveries(routineId: string, take: number) {
    return this.prisma.mcpEventDelivery.findMany({
      where: { routineId, subscription: { routineId } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take,
      select: { id: true, eventHash: true, timestamp: true, data: true },
    });
  }

  /**
   * Credential values the server's settings hold, redacted from a delivered event as from a
   * polled one. A server no longer available to the bot has none to give.
   */
  async credentialValues(scope: Scope, serverId: string): Promise<string[]> {
    const installId = installIdOf(serverId);
    if (installId) {
      const install = await this.prisma.capabilityInstall.findFirst({
        where: { ...availableInstalls(scope), id: installId },
      });
      if (!install) return [];
      const signal = deadlineSignal(TIMEOUT_MS);
      const { credential } = await installConnection(this.connectionDeps(), install, scope, signal);
      return credential ? [credential] : [];
    }
    const server = await this.prisma.mcpServer.findFirst({
      where: { ...(await availableServers(this.prisma, scope)), id: serverId },
      select: { secretId: true },
    });
    if (!server?.secretId) return [...this.oauth.defaultClientSecrets()];
    const material = await this.material(server.secretId, scope, deadlineSignal(TIMEOUT_MS));
    return [...oauthMaterialSecrets(material), ...this.oauth.defaultClientSecrets()];
  }

  /**
   * Unsubscribes, best effort, then deletes the subscription with its secret. The server also
   * ends a subscription nobody renews, so a failed unsubscribe only delays that.
   */
  async release(subscription: McpEventSubscription) {
    await bestEffort("mcp.events.unsubscribe", this.unsubscribe(subscription));
    await this.prisma.secret.deleteMany({
      where: { id: subscription.secretId, kind: MCP_EVENT_WEBHOOK_SECRET_KIND },
    });
  }

  /**
   * The sweep behind subscriptions: releases those whose routine is gone, off, or watches
   * something else now. Returns how many it released.
   */
  async releaseStale(_now: Date, take = 100): Promise<number> {
    const rows = await this.prisma.mcpEventSubscription.findMany({
      orderBy: { updatedAt: "asc" },
      take,
      include: {
        routine: {
          select: { active: true, watch: true, userId: true, botId: true, spaceId: true },
        },
      },
    });
    let released = 0;
    for (const row of rows) {
      const watch = row.routine?.active
        ? RoutineWatchSchema.safeParse(row.routine.watch).data
        : null;
      const event = watch?.kind === "mcp" ? watch.mcpEvent : undefined;
      if (row.routine && event && subscriptionMatches(row, row.routine, event)) continue;
      await this.release(row);
      released++;
    }
    return released;
  }

  private async unsubscribe(subscription: McpEventSubscription) {
    const origin = this.deliveryOrigin;
    if (!origin) return;
    const scope = {
      spaceId: subscription.spaceId,
      userId: subscription.userId,
      botId: subscription.botId,
    };
    const server = await this.requireServer(scope, subscription.serverId);
    await this.withProtocol(server, scope, async (client) => {
      const event = {
        serverId: subscription.serverId,
        name: subscription.eventName,
        arguments: readJsonColumn(
          McpRoutineEventSchema.shape.arguments,
          subscription.eventArguments,
          { table: "mcp_event_subscriptions", column: "eventArguments", id: subscription.id },
          "reject",
        ),
      };
      const headers = await this.watchedType(client, event, ["webhook"])
        .then(({ headers }) => headers)
        .catch(() => ({}));
      await client.send(
        "events/unsubscribe",
        {
          name: event.name,
          arguments: event.arguments,
          delivery: { url: new URL(mcpEventDeliveryPath(subscription.id), origin).href },
          ...(subscription.remoteId ? { id: subscription.remoteId } : {}),
        },
        headers,
      );
    });
  }

  private async createSubscription(
    routine: RoutineScope,
    event: McpRoutineEvent,
    revision: number,
  ) {
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    const operationId = `mcp-events.subscribe:${routine.id}`;
    const stored = await this.secrets.put(secret, {
      operationId,
      traceId: operationId,
      spaceId: routine.spaceId,
      userId: routine.userId,
      botId: routine.botId,
      signal: deadlineSignal(TIMEOUT_MS),
    });
    const created = persistPreparedSecret(this.prisma, this.secrets, stored, () =>
      this.prisma.$transaction(async (tx) => {
        await tx.secret.create({
          data: {
            id: stored.id,
            userId: routine.userId,
            spaceId: routine.spaceId,
            kind: MCP_EVENT_WEBHOOK_SECRET_KIND,
            ciphertext: stored.ciphertext,
          },
        });
        return tx.mcpEventSubscription.create({
          data: {
            spaceId: routine.spaceId,
            userId: routine.userId,
            botId: routine.botId,
            routineId: routine.id,
            serverId: event.serverId,
            serverRevision: revision,
            eventName: event.name,
            eventArguments: event.arguments,
            secretId: stored.id,
          },
        });
      }),
    );
    return created.catch((error: unknown) => {
      // Another check of the same routine subscribed first; the next check uses its subscription.
      if (isUniqueViolation(error)) throw new McpEventRequestError(SUBSCRIBING, true);
      throw error;
    });
  }

  /** The subscription's signing secret, which only the server it was made with ever receives. */
  private async subscriptionSecret(subscription: McpEventSubscription) {
    const secret = await this.prisma.secret.findFirst({
      where: { id: subscription.secretId, kind: MCP_EVENT_WEBHOOK_SECRET_KIND },
    });
    if (!secret) throw new McpEventRequestError(NOT_SUBSCRIBED, true);
    return this.secrets.load(secret.ciphertext, {
      recordId: secret.id,
      signal: deadlineSignal(TIMEOUT_MS),
    });
  }

  /** Hold the configuration, assignment, and organization access until the run commits. */
  async stillAuthorized(
    tx: ServerDb & Pick<Prisma.TransactionClient, "$queryRaw">,
    scope: Scope,
    serverId: string,
    revision: number,
  ) {
    const installId = installIdOf(serverId);
    if (installId) {
      return (
        (await installStillAuthorized(tx, scope, installId, revision)) &&
        Boolean(await botInScope(tx, scope))
      );
    }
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

  private async requireServer(scope: Scope, serverId: string): Promise<EventSource> {
    const installId = installIdOf(serverId);
    if (installId) {
      const install =
        (await botInScope(this.prisma, scope)) &&
        (await this.prisma.capabilityInstall.findFirst({
          where: { ...availableInstalls(scope), id: installId },
          select: { id: true, name: true, source: true, secretId: true, config: true },
        }));
      if (!install) throw new McpEventRequestError("This MCP server is unavailable to the bot.");
      return {
        id: serverId,
        revision: installRevision(install),
        endpoint: install.source,
        install,
      };
    }
    const server =
      (await botInScope(this.prisma, scope)) &&
      (await this.prisma.mcpServer.findFirst({
        where: { ...(await availableServers(this.prisma, scope)), id: serverId },
      }));
    if (!server?.endpoint)
      throw new McpEventRequestError("This MCP server is unavailable to the bot.");
    return { ...server, endpoint: server.endpoint };
  }

  private connectionDeps() {
    return { prisma: this.prisma, secrets: this.secrets };
  }

  /** The event's advertised type, required to support one of `deliveries`, and its routing headers. */
  private async watchedType(client: EventProtocol, event: McpRoutineEvent, deliveries: Delivery[]) {
    const args = event.arguments;
    const type = (await eventTypes(client, deliveries)).find(({ name }) => name === event.name);
    if (!type) {
      throw deliveries.includes("webhook")
        ? this.unsupported()
        : new McpEventRequestError("This MCP event does not support polling.");
    }
    if (type.inputSchema.required?.some((name) => !Object.hasOwn(args, name))) {
      throw new McpEventRequestError("Fill in the required MCP event arguments.");
    }
    const headers = eventArgumentHeaders(eventHeaderParams(type.inputSchema) ?? [], args);
    if (!headers) throw new McpEventRequestError("Check the MCP event arguments.");
    return { type, headers };
  }

  private async material(secretId: string, scope: Scope, signal: AbortSignal) {
    const secret = await this.prisma.secret.findFirst({
      where: { id: secretId, ...serverSecretIn(scope) },
    });
    if (!secret) {
      throw new McpEventRequestError("The MCP server connection changed. Try again.", true);
    }
    try {
      return JSON.parse(
        await this.secrets.load(secret.ciphertext, { recordId: secret.id, signal }),
      ) as OAuthMaterial;
    } catch (error) {
      if (error instanceof SyntaxError || isPermanentDecryptFailure(error)) {
        throw new McpEventRequestError("Reconnect the MCP server to receive events.");
      }
      throw error;
    }
  }

  private async withProtocol<T>(
    server: EventSource,
    scope: Scope,
    use: (client: EventProtocol, secretValues: () => string[]) => Promise<T>,
  ): Promise<T> {
    const signal = deadlineSignal(TIMEOUT_MS);
    const endpoint = new URL(server.endpoint);
    const localHttp = endpoint.protocol === "http:" && isLocalhostOrLoopbackIp(endpoint.hostname);
    // An app connects as its tool calls do: its own headers and credential, never OAuth.
    const app = server.install
      ? await installConnection(this.connectionDeps(), server.install, scope, signal)
      : undefined;
    const material: OAuthMaterial =
      !server.install && server.secretId ? await this.material(server.secretId, scope, signal) : {};
    const oauth =
      !server.install && (!localHttp || this.allowPrivateEndpoint === true)
        ? await this.oauth.providerFor(server, scope, {
            material,
            secretId: server.secretId ?? undefined,
          })
        : undefined;
    const configured = new Headers(app ? app.headers : material.headers);
    const reserved = ["accept", "content-type", "mcp-protocol-version", "mcp-method", "mcp-name"];
    for (const name of [...configured.keys()]) {
      if (reserved.includes(name) || name.startsWith("mcp-param-")) configured.delete(name);
    }
    if (material.secret) {
      configured.set(
        "authorization",
        material.secret.startsWith("Bearer ") ? material.secret : `Bearer ${material.secret}`,
      );
    }
    const sentTokens = new Set<string>();
    const secretValues = () => [
      ...(app?.credential ? [app.credential] : []),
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
