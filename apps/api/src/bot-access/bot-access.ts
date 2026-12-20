import { randomUUID } from "node:crypto";
import { createRouterClient, ORPCError, onError } from "@orpc/server";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { taskCallbackJob } from "@rakazo/adapter-kit";
import {
  apiKeyStillGrants,
  assertCallbackUrl,
  readPublicTask,
  taskCallbackSecret,
} from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import type { McpOAuthGrant } from "@rakazo/auth/mcp-oauth";
import type {
  Actor,
  CreateManagedBotInput,
  ManagedBot,
  ManagedNameInput,
  ManagedOrganization,
  ManagedSpace,
  PublicBot,
  PublicTask,
  UpdateManagedBotInput,
} from "@rakazo/contracts";
import { canonicalPiProviderId, taskSettled } from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  assertSpaceNotPaused,
  conversationModeOf,
  GUEST_ROLE,
  isOwnerRole,
  LIVE_ORGANIZATION,
  organizationRole,
  parseComputerMode,
  recordAuditEvent,
  runAsSystem,
  runAsTenant,
  SpacePausedError,
  spacePaused,
  visibleBotWhere,
} from "@rakazo/db";
import { clientErrorStatus } from "../client-error-status.js";
import type { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";
import { ownSentTask, TASK_EVENTS } from "../threads/thread-send.js";

/** Live task streams and waits one key may hold open in one process. */
export const MAX_OPEN_FOLLOWS_PER_KEY = 20;

/** The person a request's API key acts for. */
export type KeyCaller = { userId: string; email: string; keyId: string };
export type BotCaller = KeyCaller | McpOAuthGrant;

const MANAGED_BOT_SELECT = {
  id: true,
  spaceId: true,
  userId: true,
  name: true,
  description: true,
  instructions: true,
  color: true,
  notifyOnFinish: true,
  modelProvider: true,
  modelId: true,
  thinkingLevel: true,
  conversationMode: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
  computer: { select: { scope: true } },
} as const;

type ManagedBotRecord = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  description: string;
  instructions: string;
  color: string;
  notifyOnFinish: boolean;
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  conversationMode: string;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  computer: { scope: string } | null;
};

/** Why a request was refused before it reached a bot, answered as each surface's own error. */
export class ApiKeyRefusal extends ClientError {
  constructor(
    kind: "UNAUTHORIZED" | "TOO_MANY_REQUESTS",
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(kind, message);
  }
}

/** The key a request presents: `Authorization: Bearer <key>`, as OpenAI clients send it. */
export function presentedApiKey(headers: Headers): string | null {
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(headers.get("authorization") ?? "")?.[1];
  return bearer ?? headers.get("x-api-key")?.trim() ?? null;
}

/**
 * How a public API surface answers a failure: a refusal the caller can act on keeps its status
 * and message; anything else is a server error, which propagates to be logged.
 */
export function publicApiFailure(
  error: unknown,
): { status: number; message: string; retryAfterSeconds?: number } | null {
  if (error instanceof ApiKeyRefusal)
    return {
      status: clientErrorStatus(error.kind),
      message: error.message,
      retryAfterSeconds: error.retryAfterSeconds,
    };
  if (error instanceof ClientError)
    return { status: clientErrorStatus(error.kind), message: error.message };
  if (error instanceof ORPCError && (error.status < 500 || error.status === 503))
    return { status: error.status, message: error.message };
  return null;
}

export type BotAccessDeps = {
  prisma: PrismaClient;
  auth: Pick<Auth, "verifyApiKey">;
  router: ReturnType<typeof createRouter>;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn">;
  /** Derives each callback's signing secret; see `taskCallbackRootKey`. */
  taskCallbackRootKey: string;
};

/**
 * What an API key can do with the bots its person can use. Every bot action goes through the
 * app's own procedures as that person, in the Space the bot is in, so a key sees exactly what
 * its person sees and a turn runs the way a message from the app does.
 */
export function createBotAccess(deps: BotAccessDeps) {
  const { prisma } = deps;
  // Live follows each key holds in this process; each one listens and rechecks its key.
  const openFollows = new Map<string, number>();
  /** Checked before a message is sent too, so a refused follow never leaves a turn behind. */
  const followKey = (caller: BotCaller) =>
    "keyId" in caller ? caller.keyId : JSON.stringify([caller.userId, caller.clientId]);
  const assertCanFollow = (caller: BotCaller) => {
    if ((openFollows.get(followKey(caller)) ?? 0) >= MAX_OPEN_FOLLOWS_PER_KEY)
      throw new ClientError("TOO_MANY_REQUESTS", "Too many open streams for this API key");
  };
  const releaseFollow = (keyId: string) => {
    const open = (openFollows.get(keyId) ?? 1) - 1;
    if (open > 0) openFollows.set(keyId, open);
    else openFollows.delete(keyId);
  };

  async function authenticate(headers: Headers): Promise<KeyCaller> {
    const key = presentedApiKey(headers);
    if (!key) throw new ApiKeyRefusal("UNAUTHORIZED", "Missing API key");
    const verified = await deps.auth.verifyApiKey(key);
    if (!verified.ok) {
      if (verified.reason === "rate_limited")
        throw new ApiKeyRefusal(
          "TOO_MANY_REQUESTS",
          "Too many requests for this API key",
          Math.max(1, Math.ceil(verified.retryAfterMs / 1000)),
        );
      throw new ApiKeyRefusal("UNAUTHORIZED", "Invalid API key");
    }
    const user = await prisma.user.findUnique({
      where: { id: verified.userId },
      select: { email: true, deactivatedAt: true },
    });
    // The directory turned the account off: its keys stop with its sessions.
    if (!user || user.deactivatedAt) throw new ApiKeyRefusal("UNAUTHORIZED", "Invalid API key");
    return { userId: verified.userId, email: user.email, keyId: verified.keyId };
  }

  /** The member the caller is in a Space, or nothing once they left it or it is being deleted. */
  async function memberActor(caller: BotCaller, spaceId: string): Promise<Actor | null> {
    const membership = await prisma.spaceMember.findFirst({
      where: { userId: caller.userId, spaceId, space: { deletingAt: null } },
      select: { spaceId: true },
    });
    return membership
      ? { userId: caller.userId, spaceId, email: caller.email, isDeploymentOwner: false }
      : null;
  }

  async function stillGrants(caller: BotCaller, spaceId: string) {
    if ("keyId" in caller) {
      return apiKeyStillGrants(prisma, {
        keyId: caller.keyId,
        userId: caller.userId,
        spaceId,
      });
    }
    return (
      (await caller.stillActive()) &&
      Boolean(await memberActor(caller, spaceId)) &&
      !(await spacePaused(prisma, spaceId))
    );
  }

  function client(
    caller: BotCaller,
    actor: Actor,
    signal?: AbortSignal,
    publicApiAudit?: { keyId?: string; fields: string },
  ) {
    return createRouterClient(deps.router, {
      // Domain errors become the same answers the app's own requests get.
      interceptors: [onError((error, { path }) => handleRpcError(error, path, signal))],
      context: {
        actor,
        signal,
        ...(publicApiAudit ? { publicApiAudit } : {}),
        // A long wait ends when the key is revoked, the account is turned off or the person
        // leaves the Space.
        stillAuthorized: () => stillGrants(caller, actor.spaceId),
      },
    });
  }

  async function spaceActors(caller: BotCaller) {
    const memberships = await prisma.spaceMember.findMany({
      where: { userId: caller.userId, space: { deletingAt: null } },
      orderBy: [{ space: { isDefault: "desc" } }, { createdAt: "asc" }],
      select: { spaceId: true, role: true, space: { select: { name: true, pausedAt: true } } },
    });
    return memberships.map(({ spaceId, role, space }) => ({
      actor: { userId: caller.userId, spaceId, email: caller.email, isDeploymentOwner: false },
      spaceName: space.name,
      paused: Boolean(space.pausedAt),
      isOwner: Boolean(role && isOwnerRole(role)),
    }));
  }

  /** The bots of the caller's Spaces that are not paused. */
  async function listBots(caller: BotCaller): Promise<Array<PublicBot & { actor: Actor }>> {
    const spaces = (await spaceActors(caller)).filter((space) => !space.paused);
    const listed = await Promise.all(
      spaces.map(async ({ actor, spaceName }) =>
        (await client(caller, actor).bots.list()).map((bot) => ({
          id: bot.id,
          name: bot.name,
          space: { id: actor.spaceId, name: spaceName },
          actor,
        })),
      ),
    );
    return listed.flat();
  }

  /**
   * Management for integrations: organizations, Spaces and bots through the app's own
   * procedures, so a key can never do more than the person it belongs to. Reads that span
   * Spaces use a narrow query filtered by the caller's membership.
   */
  async function memberActorOrThrow(caller: BotCaller, spaceId: string): Promise<Actor> {
    const actor = await memberActor(caller, spaceId);
    if (!actor) throw new ClientError("NOT_FOUND", "No Space with that id");
    return actor;
  }

  function managementActor(caller: BotCaller, spaceId: string): Actor {
    return {
      userId: caller.userId,
      spaceId,
      email: caller.email,
      isDeploymentOwner: false,
    };
  }

  const apiKeyId = (caller: BotCaller) => ("keyId" in caller ? caller.keyId : undefined);

  /** A member of a Space that may be mid-deletion; the procedure resumes its own claim. */
  async function deletionSpaceActor(caller: BotCaller, spaceId: string): Promise<Actor> {
    const membership = await prisma.spaceMember.findFirst({
      where: { userId: caller.userId, spaceId },
      select: { spaceId: true },
    });
    if (!membership) throw new ClientError("NOT_FOUND", "No Space with that id");
    return managementActor(caller, spaceId);
  }

  /** Live membership with the Space's current owner and pause state for management reads. */
  async function spaceAccess(caller: BotCaller, spaceId: string) {
    const membership = await prisma.spaceMember.findFirst({
      where: { userId: caller.userId, spaceId, space: { deletingAt: null } },
      select: { role: true, space: { select: { pausedAt: true } } },
    });
    if (!membership) throw new ClientError("NOT_FOUND", "No Space with that id");
    return {
      actor: managementActor(caller, spaceId),
      isOwner: isOwnerRole(membership.role),
      paused: Boolean(membership.space.pausedAt),
    };
  }

  function managedBotDto(bot: ManagedBotRecord, userId: string): ManagedBot {
    return {
      id: bot.id,
      spaceId: bot.spaceId,
      name: bot.name,
      description: bot.description,
      instructions: bot.instructions ?? "",
      color: bot.color,
      notifyOnFinish: bot.notifyOnFinish,
      computerMode: bot.computer ? parseComputerMode(bot.computer.scope) : "team",
      modelProvider: bot.modelProvider ? canonicalPiProviderId(bot.modelProvider) : null,
      modelId: bot.modelId ?? null,
      thinkingLevel: (bot.thinkingLevel as ManagedBot["thinkingLevel"]) ?? null,
      conversationMode: conversationModeOf(bot),
      createdByYou: bot.userId === userId,
      archivedAt: bot.archivedAt?.toISOString() ?? null,
      createdAt: bot.createdAt.toISOString(),
      updatedAt: bot.updatedAt.toISOString(),
    };
  }

  /**
   * Reads a bot's settings for management without loading chat previews or provisioning
   * private threads; membership, deletion, archive and bot visibility all hold in the query.
   */
  async function loadManagedBot(
    caller: BotCaller,
    actor: Actor,
    spaceId: string,
    botId: string,
    isOwner: boolean,
  ): Promise<ManagedBotRecord | null> {
    return runAsTenant(actor, () =>
      prisma.bot.findFirst({
        where: {
          id: botId,
          spaceId,
          archivedAt: null,
          space: { deletingAt: null, memberships: { some: { userId: caller.userId } } },
          AND: [visibleBotWhere(caller.userId, isOwner)],
        },
        select: MANAGED_BOT_SELECT,
      }),
    );
  }

  /** A Space the person belongs to, with the bot's creator, or a refusal that hides it. */
  async function findBotInSpace(caller: BotCaller, spaceId: string, botId: string) {
    const bot = await runAsSystem("find a bot for an API caller", () =>
      prisma.bot.findFirst({
        where: {
          id: botId,
          spaceId,
          space: { deletingAt: null, memberships: { some: { userId: caller.userId } } },
        },
        select: { userId: true, name: true },
      }),
    );
    if (!bot) throw new ClientError("NOT_FOUND", "No bot with that id");
    return bot;
  }

  /** A Space for account-wide work; a person whose Spaces are all paused cannot act. */
  async function activeSpaceActor(caller: BotCaller): Promise<Actor> {
    const spaces = await spaceActors(caller);
    const active = spaces.find((space) => !space.paused) ?? spaces[0];
    if (!active) throw new ClientError("NOT_FOUND", "No organization");
    if (active.paused) throw new SpacePausedError();
    return active.actor;
  }

  /** Organization reads stay available while every Space is paused, as in the app. */
  async function organizationReadActor(caller: BotCaller): Promise<Actor> {
    const spaces = await spaceActors(caller);
    const space = spaces.find((entry) => !entry.paused) ?? spaces[0];
    if (!space) throw new ClientError("NOT_FOUND", "No organization");
    return space.actor;
  }

  async function listOrganizations(caller: BotCaller): Promise<ManagedOrganization[]> {
    const listed = await client(caller, await organizationReadActor(caller)).organizations.list();
    return listed.organizations.map((organization) => ({
      id: organization.id,
      name: organization.name,
      role: organization.role,
      defaultSpaceId: organization.defaultSpaceId,
    }));
  }

  async function getOrganization(
    caller: BotCaller,
    organizationId: string,
  ): Promise<ManagedOrganization> {
    // 显式组织 ID 直接按成员关系校验，不依赖可能隐藏个人组织的导航列表。
    const membership = await runAsSystem("find an API caller's organization", () =>
      prisma.member.findFirst({
        where: {
          organizationId,
          userId: caller.userId,
          role: { not: GUEST_ROLE },
          organization: LIVE_ORGANIZATION,
        },
        select: {
          role: true,
          organization: {
            select: {
              id: true,
              name: true,
              spaces: { where: { isDefault: true }, select: { id: true }, take: 1 },
            },
          },
        },
      }),
    );
    if (!membership) throw new ClientError("NOT_FOUND", "No organization with that id");
    const spaces = await runAsSystem("list a caller's Spaces in an organization", () =>
      prisma.spaceMember.findMany({
        where: { userId: caller.userId, organizationId, space: { deletingAt: null } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { spaceId: true, role: true, space: { select: { pausedAt: true } } },
      }),
    );
    const organization = membership.organization;
    const defaultSpace = organization.spaces[0];
    if (!defaultSpace) throw new ClientError("NOT_FOUND", "No organization with that id");
    const active = spaces.filter((space) => space.space.pausedAt === null);
    const landing = active.length ? active : spaces;
    return {
      id: organization.id,
      name: organization.name,
      role: organizationRole(membership.role),
      defaultSpaceId:
        landing.find((space) => space.spaceId === defaultSpace.id)?.spaceId ??
        landing.find((space) => isOwnerRole(space.role))?.spaceId ??
        landing[0]?.spaceId ??
        defaultSpace.id,
    };
  }

  async function createOrganization(
    caller: BotCaller,
    input: ManagedNameInput,
  ): Promise<ManagedOrganization> {
    const created = await client(caller, await activeSpaceActor(caller)).organizations.create(
      input,
    );
    return {
      id: created.id,
      name: created.name,
      role: "owner",
      defaultSpaceId: created.defaultSpaceId,
    };
  }

  async function organizationMemberRole(
    caller: BotCaller,
    organizationId: string,
    liveOnly = true,
  ): Promise<string | null> {
    const member = await runAsSystem("find an API caller's organization role", () =>
      prisma.member.findFirst({
        where: {
          organizationId,
          userId: caller.userId,
          role: { not: "guest" },
          ...(liveOnly ? { organization: LIVE_ORGANIZATION } : {}),
        },
        select: { role: true },
      }),
    );
    return member?.role ?? null;
  }

  async function requireOrganizationOwner(
    caller: BotCaller,
    organizationId: string,
    verb: "rename" | "delete",
    liveOnly = true,
  ) {
    const role = await organizationMemberRole(caller, organizationId, liveOnly);
    if (!role) throw new ClientError("NOT_FOUND", "No organization with that id");
    if (!isOwnerRole(role))
      throw new ClientError("FORBIDDEN", `Only an organization owner can ${verb} it`);
  }

  async function renameOrganization(
    caller: BotCaller,
    organizationId: string,
    input: ManagedNameInput,
  ) {
    await requireOrganizationOwner(caller, organizationId, "rename");
    return client(caller, await activeSpaceActor(caller)).organizations.rename({
      organizationId,
      name: input.name,
    });
  }

  async function removeOrganization(caller: BotCaller, organizationId: string) {
    // 删除失败后默认 Space 会保留 deletingAt 以支持重试，因此删除资格不要求组织仍为活动状态。
    await requireOrganizationOwner(caller, organizationId, "delete", false);
    await client(caller, await activeSpaceActor(caller)).organizations.remove({ organizationId });
    return { ok: true as const };
  }

  async function listSpaces(caller: BotCaller, organizationId: string): Promise<ManagedSpace[]> {
    await getOrganization(caller, organizationId);
    const spaces = await runAsSystem("list a caller's Spaces in an organization", () =>
      prisma.space.findMany({
        where: {
          organizationId,
          deletingAt: null,
          memberships: { some: { userId: caller.userId } },
        },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        select: {
          id: true,
          name: true,
          isDefault: true,
          memberships: { where: { userId: caller.userId }, select: { role: true }, take: 1 },
        },
      }),
    );
    return spaces.map((space) => ({
      id: space.id,
      name: space.name,
      organizationId,
      isDefault: space.isDefault,
      canManage: space.memberships[0]?.role === "owner",
    }));
  }

  async function getSpace(caller: BotCaller, spaceId: string): Promise<ManagedSpace> {
    const membership = await runAsSystem("find a Space for an API caller", () =>
      prisma.spaceMember.findFirst({
        where: { spaceId, userId: caller.userId, space: { deletingAt: null } },
        select: {
          role: true,
          organizationId: true,
          space: { select: { name: true, isDefault: true } },
        },
      }),
    );
    if (!membership) throw new ClientError("NOT_FOUND", "No Space with that id");
    return {
      id: spaceId,
      name: membership.space.name,
      organizationId: membership.organizationId,
      isDefault: membership.space.isDefault,
      canManage: membership.role === "owner",
    };
  }

  async function createSpace(
    caller: BotCaller,
    organizationId: string,
    input: ManagedNameInput,
  ): Promise<ManagedSpace> {
    await getOrganization(caller, organizationId);
    // The app creates a Space in the organization of the Space it is asked from.
    const memberships = await runAsSystem("find a Space in an organization for an API caller", () =>
      prisma.spaceMember.findMany({
        where: { userId: caller.userId, organizationId, space: { deletingAt: null } },
        orderBy: [{ space: { isDefault: "desc" } }, { createdAt: "asc" }],
        select: { spaceId: true, space: { select: { pausedAt: true } } },
      }),
    );
    const membership = memberships.find((row) => row.space.pausedAt === null);
    if (!membership) {
      if (memberships.length) throw new SpacePausedError();
      throw new ClientError("NOT_FOUND", "No Space in that organization");
    }
    const created = await client(caller, managementActor(caller, membership.spaceId)).spaces.create(
      { ...input, organizationId },
    );
    return {
      id: created.id,
      name: created.name,
      organizationId: created.organizationId,
      isDefault: false,
      canManage: true,
    };
  }

  async function renameSpace(caller: BotCaller, spaceId: string, input: ManagedNameInput) {
    const actor = await memberActorOrThrow(caller, spaceId);
    return client(caller, actor).spaces.rename({ spaceId, name: input.name });
  }

  async function removeSpace(caller: BotCaller, spaceId: string) {
    const actor = await deletionSpaceActor(caller, spaceId);
    await client(caller, actor).spaces.remove({ spaceId });
    return { ok: true as const };
  }

  async function listBotsInSpace(caller: BotCaller, spaceId: string): Promise<ManagedBot[]> {
    const access = await spaceAccess(caller, spaceId);
    if (access.paused) throw new SpacePausedError();
    const bots = await runAsTenant(access.actor, () =>
      prisma.bot.findMany({
        where: {
          spaceId,
          archivedAt: null,
          space: { deletingAt: null, memberships: { some: { userId: caller.userId } } },
          AND: [visibleBotWhere(caller.userId, access.isOwner)],
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
        select: MANAGED_BOT_SELECT,
      }),
    );
    return bots.map((bot) => managedBotDto(bot, caller.userId));
  }

  async function createBot(
    caller: BotCaller,
    spaceId: string,
    input: CreateManagedBotInput,
  ): Promise<ManagedBot> {
    const actor = await memberActorOrThrow(caller, spaceId);
    const bot = await client(caller, actor).bots.create(input);
    await recordAuditEvent({
      action: "bot.created",
      actor: { type: "user", id: caller.userId },
      spaceId,
      target: { type: "bot", id: bot.id, label: bot.name },
      metadata: { via: "api_key", key_id: apiKeyId(caller) },
    });
    const row = await loadManagedBot(caller, actor, spaceId, bot.id, false);
    if (!row) throw new ClientError("NOT_FOUND", "No bot with that id");
    return managedBotDto(row, caller.userId);
  }

  async function getBot(caller: BotCaller, spaceId: string, botId: string): Promise<ManagedBot> {
    const access = await spaceAccess(caller, spaceId);
    if (access.paused) throw new SpacePausedError();
    const row = await loadManagedBot(caller, access.actor, spaceId, botId, access.isOwner);
    if (!row) throw new ClientError("NOT_FOUND", "No bot with that id");
    return managedBotDto(row, caller.userId);
  }

  async function updateBot(
    caller: BotCaller,
    spaceId: string,
    botId: string,
    input: UpdateManagedBotInput,
  ): Promise<ManagedBot> {
    await findBotInSpace(caller, spaceId, botId);
    const fields = Object.keys(input).sort().join(",");
    await client(caller, managementActor(caller, spaceId), undefined, {
      keyId: apiKeyId(caller),
      fields,
    }).bots.update({
      botId,
      ...input,
    });
    const access = await spaceAccess(caller, spaceId);
    const row = await loadManagedBot(caller, access.actor, spaceId, botId, access.isOwner);
    if (!row) throw new ClientError("NOT_FOUND", "No bot with that id");
    return managedBotDto(row, caller.userId);
  }

  async function removeBot(caller: BotCaller, spaceId: string, botId: string) {
    const existing = await findBotInSpace(caller, spaceId, botId);
    const result = await client(caller, managementActor(caller, spaceId)).bots.remove({
      botId,
      deleteMemories: false,
    });
    if (!result.alreadyRemoved)
      await recordAuditEvent({
        action: "bot.deleted",
        actor: { type: "user", id: caller.userId },
        spaceId,
        target: { type: "bot", id: botId, label: existing.name },
        metadata: { via: "api_key", key_id: apiKeyId(caller) },
      });
    return { ok: true as const };
  }

  /** A bot by id, or by a name only one of the caller's bots has. */
  async function resolveBot(caller: BotCaller, ref: string) {
    const bots = await listBots(caller);
    const byId = bots.find((bot) => bot.id === ref);
    if (byId) return byId;
    const named = bots.filter((bot) => bot.name.toLowerCase() === ref.toLowerCase());
    if (named.length === 1) return named[0]!;
    if (named.length > 1)
      throw new ClientError("BAD_REQUEST", "More than one bot has that name; use its id");
    const paused = (await spaceActors(caller)).filter((space) => space.paused);
    if (paused.length) {
      const ownerSpaceIds = paused.filter((space) => space.isOwner).map((s) => s.actor.spaceId);
      const memberSpaceIds = paused.filter((space) => !space.isOwner).map((s) => s.actor.spaceId);
      const pausedVisible = await runAsSystem("find a bot in a paused Space", () =>
        prisma.bot.count({
          where: {
            AND: [
              { OR: [{ id: ref }, { name: { equals: ref, mode: "insensitive" } }] },
              {
                OR: [
                  ...(ownerSpaceIds.length > 0 ? [{ spaceId: { in: ownerSpaceIds } }] : []),
                  ...(memberSpaceIds.length > 0
                    ? [
                        {
                          spaceId: { in: memberSpaceIds },
                          AND: [visibleBotWhere(caller.userId, false)],
                        },
                      ]
                    : []),
                ],
              },
            ],
          },
        }),
      );
      if (pausedVisible) throw new SpacePausedError();
    }
    throw new ClientError("NOT_FOUND", "No bot with that id or name");
  }

  /** The task's Space as its owner's member, found by a narrow lookup that spans Spaces. */
  async function taskActor(caller: BotCaller, taskId: string) {
    const task = await runAsSystem("find the Space of an API caller's task", () =>
      prisma.task.findFirst({
        where: { id: taskId, userId: caller.userId },
        select: { spaceId: true, botId: true },
      }),
    );
    const actor = task && (await memberActor(caller, task.spaceId));
    if (!task || !actor) throw new ClientError("NOT_FOUND", "No task with that id");
    await assertSpaceNotPaused(prisma, actor.spaceId);
    return { actor, botId: task.botId };
  }

  async function readTask(actor: Actor, taskId: string, beforeSeq?: number): Promise<PublicTask> {
    const task = await runAsTenant(actor, () =>
      readPublicTask(prisma, { taskId, userId: actor.userId, spaceId: actor.spaceId }, beforeSeq),
    );
    if (!task) throw new ClientError("NOT_FOUND", "No task with that id");
    return task;
  }

  async function ownTaskId(
    actor: Actor,
    sent: { threadId: string; clientNonce: string; taskId: string },
  ): Promise<{ taskId: string; seq: number | undefined }> {
    const own = await runAsTenant(actor, () => ownSentTask(prisma, actor, sent));
    if (!own)
      throw new ClientError(
        "CONFLICT",
        "The bot is busy with someone else's request. Your message is in its chat, so do not send it again",
      );
    return own;
  }

  /** Sends one message to a bot's chat, as the person would from the app. */
  async function send(caller: BotCaller, actor: Actor, botId: string, text: string) {
    const rpc = client(caller, actor);
    // Read before sending, so a follower sees every event the turn writes.
    const { threadId, cursor } = await rpc.threads.head({ botId });
    const clientNonce = `api:${randomUUID()}`;
    const sent = await rpc.threads.send({ botId, text, clientNonce });
    const own = await ownTaskId(actor, { threadId, clientNonce, taskId: sent.taskId });
    return { taskId: own.taskId, messageSeq: own.seq, cursor };
  }

  /**
   * Reports a task to `url`; the job commits with the row, so a stopped process loses nothing. It
   * looks at once, since a turn may have ended before the row existed for its end to find.
   */
  async function watchTask(keyId: string, actor: Actor, taskId: string, url: string) {
    await runAsTenant(actor, () =>
      prisma.$transaction(async (tx) => {
        await tx.taskCallback.upsert({
          where: { taskId },
          create: {
            taskId,
            url,
            spaceId: actor.spaceId,
            userId: actor.userId,
            issuerKeyId: keyId,
          },
          // A new address or key starts fresh, so its receiver hears the current state too.
          update: { url, issuerKeyId: keyId, deliveredRunId: null, deliveredStatus: null },
        });
        await deps.jobs.enqueueIn(tx, taskCallbackJob(taskId, new Date()));
      }),
    );
  }

  async function createTask(
    caller: BotCaller,
    input: { bot: string; text: string; callbackUrl?: string },
  ) {
    const keyId = "keyId" in caller ? caller.keyId : null;
    if (input.callbackUrl && !keyId)
      throw new ClientError("BAD_REQUEST", "Task callbacks require an API key");
    if (input.callbackUrl) await assertCallbackUrl(input.callbackUrl);
    const bot = await resolveBot(caller, input.bot);
    const { taskId, messageSeq, cursor } = await send(caller, bot.actor, bot.id, input.text);
    if (input.callbackUrl && keyId) await watchTask(keyId, bot.actor, taskId, input.callbackUrl);
    return {
      task: await readTask(bot.actor, taskId),
      // What the task said before this message, when the message joined a task already going.
      earlierOutput:
        messageSeq === undefined ? "" : (await readTask(bot.actor, taskId, messageSeq)).output,
      actor: bot.actor,
      cursor,
      callbackSecret:
        input.callbackUrl && keyId
          ? taskCallbackSecret(deps.taskCallbackRootKey, keyId, input.callbackUrl)
          : undefined,
    };
  }

  /**
   * A follow-up in the task's chat; it answers a question the task is waiting on. Once the task
   * has ended, the follow-up starts a new one, which is returned and reported to the same address.
   */
  async function sendToTask(caller: BotCaller, taskId: string, text: string) {
    const { actor, botId } = await taskActor(caller, taskId);
    const sent = await send(caller, actor, botId, text);
    const [callback, joined] = await runAsTenant(actor, () =>
      Promise.all(
        [taskId, sent.taskId].map((id) =>
          prisma.taskCallback.findUnique({
            where: { taskId: id },
            select: { url: true, issuerKeyId: true },
          }),
        ),
      ),
    );
    if (callback && sent.taskId === taskId) {
      // The same task goes on: its callback checks again now.
      await deps.jobs.enqueue(taskCallbackJob(taskId, new Date()));
    } else if (callback && !joined) {
      // A new task, signed as before with the key that asked for the first callback. A task
      // that already reports somewhere keeps its own address.
      await watchTask(callback.issuerKeyId, actor, sent.taskId, callback.url);
    }
    return { task: await readTask(actor, sent.taskId), actor, cursor: sent.cursor };
  }

  async function getTask(caller: BotCaller, taskId: string) {
    const { actor, botId } = await taskActor(caller, taskId);
    // A settled task is never followed, so it needs no cursor and stays readable once its bot
    // is archived.
    const settled = await readTask(actor, taskId);
    if (taskSettled(settled.status)) return { task: settled, actor, cursor: 0 };
    const { cursor } = await client(caller, actor).threads.head({ botId });
    return { task: await readTask(actor, taskId), actor, cursor };
  }

  /**
   * The task each time it reads differently, ending once it settles. Follows the chat's own
   * live events from `cursor`; `null` marks a quiet stretch so a stream can keep its connection.
   */
  async function* followTask(
    caller: BotCaller,
    start: { task: PublicTask; actor: Actor; cursor: number },
    signal?: AbortSignal,
  ): AsyncGenerator<PublicTask | null> {
    let last = start.task;
    yield last;
    if (taskSettled(last.status)) return;
    assertCanFollow(caller);
    const key = followKey(caller);
    openFollows.set(key, (openFollows.get(key) ?? 0) + 1);
    const events = await client(caller, start.actor, signal)
      .threads.subscribe({ botId: last.bot_id, cursor: start.cursor })
      .catch((error: unknown) => {
        releaseFollow(key);
        throw error;
      });
    try {
      for await (const event of events) {
        if (event.type === "heartbeat") {
          yield null;
          continue;
        }
        if (!TASK_EVENTS.has(event.type)) continue;
        const next = await readTask(start.actor, last.id);
        if (
          next.output === last.output &&
          next.status === last.status &&
          next.question === last.question
        )
          continue;
        last = next;
        yield last;
        if (taskSettled(last.status)) return;
      }
    } finally {
      releaseFollow(key);
      await events.return?.();
    }
  }

  /** The task once it settles, or as it reads when `waitMs` runs out. */
  async function waitForTask(
    caller: BotCaller,
    start: { task: PublicTask; actor: Actor; cursor: number },
    waitMs: number,
    parent?: AbortSignal,
  ): Promise<PublicTask> {
    let last = start.task;
    if (waitMs <= 0 || taskSettled(last.status)) return last;
    const signal = deadlineSignal(waitMs, parent);
    try {
      for await (const task of followTask(caller, start, signal)) if (task) last = task;
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    // The wait may end just as access does; the snapshot goes only to a caller still allowed it.
    if (!(await stillGrants(caller, start.actor.spaceId)))
      throw new ApiKeyRefusal("UNAUTHORIZED", "Access has expired");
    return last;
  }

  return {
    assertCanFollow,
    authenticate,
    listBots,
    resolveBot,
    createTask,
    sendToTask,
    getTask,
    followTask,
    waitForTask,
    listOrganizations,
    createOrganization,
    getOrganization,
    renameOrganization,
    removeOrganization,
    listSpaces,
    createSpace,
    getSpace,
    renameSpace,
    removeSpace,
    listBotsInSpace,
    createBot,
    getBot,
    updateBot,
    removeBot,
  };
}

export type BotAccess = ReturnType<typeof createBotAccess>;
