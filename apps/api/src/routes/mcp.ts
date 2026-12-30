import { ORPCError } from "@orpc/server";
import type { McpServerHealthUpdate, McpServerProbe } from "@rakazo/adapters";
import {
  McpOAuthClientRequiredError,
  McpOAuthUnsupportedAuthError,
  persistPreparedSecret,
  recordMcpServerHealth,
  wakeRun,
  writeMcpServerHealth,
} from "@rakazo/adapters";
import type { Actor, McpServerConfigInput, RpcInput } from "@rakazo/contracts";
import { MCP_OAUTH_REDIRECT_MISMATCH } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma   recordSecurityEvent,
} from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  allowConnectedTool,
  allowSignedInMcpServer,
  assertCanChangeBot,
  assertEditableBotInSpace,
  assertMcpConnectionAllowed,
  assertMcpOrganizationPolicy,
  assertMcpServerAllowed,
  assertNameFreeWhereAvailable,
  assertOwnsSpacesAllowing,
  assertThreadVisible,
  availableInSpace,
  canViewBot,
  IsolationError,
  isUniqueViolation,
  lockManagedOrganization,
  lockOwner,
  lockSpacePolicy,
  managedOrganizationId,
  mcpServerIn,
  mcpServerToolKeys,
  OrganizationAdminRequiredError,
  personalOrManagedOrganizationItemIn,
  serverSecretIn,
  serverSecretOwner,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withMcpApprovalTransaction,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { assignMcpServer } from "../integrations/assign-mcp-server.js";
import {
  checkMcpSignInCard,
  lockApprovalServers,
  lockMcpAssignments,
  queueMcpConnectedRun,
  resolveMcpApprovalCards,
  revertConnectedMcpApprovals,
} from "../integrations/mcp-approval.js";
import {
  getMcpDefaultClients,
  removeMcpDefaultClient,
  saveMcpDefaultClient,
} from "../integrations/mcp-default-clients.js";
import {
  buildMcpUpdateMaterial,
  legacyMcpArgs,
  mcpUpdateMoves,
  readMcpSecretMaterial,
} from "../integrations/mcp-material.js";
import { revealMcpCredential } from "../integrations/mcp-reveal.js";
import {
  assertMcpOAuthTemplates,
  assertMcpRemoteEndpoint,
  assertMcpStdioAdmin,
  assertMcpStdioCommand,
  assertNotInOrganization,
  filterValidMcpServerDtos,
  MCP_OAUTH_PENDING_MESSAGE,
  mcpAssignmentDto,
  mcpOAuthCallbackUri,
  mcpServerDto,
  mcpViewer,
  newMcpServerOwner,
} from "../integrations/mcp-servers.js";
import { organizationServerAccess } from "../integrations/organization-server-spaces.js";
import { assertOwnSpaces, serverAvailability } from "../spaces/name-claims.js";
import { signalCapabilitiesChange } from "../spaces/organization-capabilities.js";
import type { RouterContext } from "./context.js";
import * as accounts from "./mcp-server-accounts.js";

export function mcpRoutes(ctx: RouterContext) {
  const {
    deps,
    onboardingDeps,
    mcpOAuth,
    mcpOAuthDefaults,
    mcpAwaitsOAuth,
    probeMcpServer,
    beginMcpProbe,
    removeMcpServersInTransaction,
    prepareMcpServer,
    insertMcpServer,
    announceMcpServer,
    authed,
  } = ctx;
  async function approveMcpAssignment(
    actor: Actor,
    input: { botId: string; serverId: string; threadId?: string; messageId?: string },
  ) {
    if (input.threadId) await assertThreadVisible(deps.prisma, actor, input.threadId);
    const row = await resolveMcpApprovalCards(
      onboardingDeps,
      actor,
      {
        botId: input.botId,
        serverId: input.serverId,
        status: "connected",
        threadId: input.threadId,
        messageId: input.messageId,
      },
      async (tx, decision) => {
        if (!decision.assign) throw new IsolationError();
        const assignment = await assignMcpServer(tx, actor, input);
        const runId =
          input.threadId && decision.resolved
            ? await queueMcpConnectedRun(tx, actor, {
                botId: input.botId,
                serverId: input.serverId,
                threadId: input.threadId,
              })
            : null;
        return { assignment, runId };
      },
    );
    if (!row) throw new IsolationError();
    if (row.runId) await wakeRun(deps.jobs, row.runId);
    return mcpAssignmentDto(row.assignment);
  }

  /** Leaves the server with `botIds` alone among the member's active bots, reopening the cards
   * of any bot that loses it; returns those cards' events to send once the write commits. */
  async function chooseMcpServerBots(
    tx: Prisma.TransactionClient,
    actor: Actor,
    serverId: string,
    botIds: string[],
  ) {
    const owner = { spaceId: actor.spaceId, userId: actor.userId };
    const requested = [...new Set(botIds)];
    // Any editable bot in the Space can use the member's own servers, as assignments.replace allows.
    const bots = await tx.bot.findMany({
      where: { spaceId: owner.spaceId, id: { in: requested } },
      select: {
        id: true,
        userId: true,
        conversationMode: true,
        access: true,
        spaceRole: true,
        archivedAt: true,
      },
    });
    if (bots.length !== requested.length) throw new IsolationError();
    for (const bot of bots) {
      await assertCanChangeBot(tx, actor, bot, { ignorePrivateMode: true });
    }
    // A bot archived since the choice was loaded is no longer offered, so it gains nothing.
    const chosen = bots.filter((bot) => !bot.archivedAt).map((bot) => bot.id);
    // Archived bots are not offered to choose from, so their assignments stay for a restore.
    const previous = await tx.botMcpServer.findMany({
      where: { ...owner, serverId, bot: { archivedAt: null } },
      select: { botId: true },
    });
    // A bot named in the choice is never removed, even one restored since the read above.
    const removed = previous.map((row) => row.botId).filter((botId) => !requested.includes(botId));
    const seqs = await revertConnectedMcpApprovals(
      tx,
      actor,
      removed.map((botId) => ({ botId, serverId })),
    );
    await tx.botMcpServer.deleteMany({ where: { ...owner, serverId, botId: { in: removed } } });
    await tx.botMcpServer.createMany({
      data: chosen.map((botId) => ({ ...owner, botId, serverId })),
      skipDuplicates: true,
    });
    return seqs;
  }

  /** Adds a server for every bot, or for `botIds` alone when given, in one transaction; or,
   * for an organization admin, the organization's server for every member's bots. */
  async function createMcpServer(
    actor: Actor,
    config: McpServerConfigInput,
    owner: { spaceIds?: string[]; botIds?: string[]; organization?: boolean } = {},
  ) {
    const { botIds, spaceIds } = owner;
    const organizationId = await newMcpServerOwner(deps, actor, owner.organization);
    const stored = await prepareMcpServer(actor, config);
    // A refused save drops the credential stored for it.
    const row = await persistPreparedSecret(deps.prisma, deps.secrets, stored ?? undefined, () =>
      deps.prisma.$transaction(async (tx) => {
        if (organizationId) await lockOwner(tx, organizationId, "mcp-endpoints");
        if (spaceIds) {
          if (!spaceIds.includes(actor.spaceId))
            throw new ClientError("BAD_REQUEST", "Include the current space.");
          await assertOwnSpaces(tx, actor, spaceIds);
        }
        const row = await insertMcpServer(tx, actor, config, stored, {
          availability: spaceIds ? { allSpaces: false, spaceIds } : undefined,
          everywhere: true,
          allBots: !botIds,
          ...(organizationId ? { organizationId } : {}),
        });
        await allowConnectedTool(tx, actor, mcpServerToolKeys(row));
        // A new server has no assignments, so choosing reopens no cards.
        if (botIds) await chooseMcpServerBots(tx, actor, row.id, botIds);
        return row;
      }),
    ).catch((error: unknown) => {
      // The slug comes from the name, so this is a second server with the same name.
      if (isUniqueViolation(error))
        throw new ClientError("CONFLICT", "An MCP server with that name already exists.");
      throw error;
    });
    signalCapabilitiesChange(deps.prisma, deps.events, actor.spaceId, organizationId);
    return announceMcpServer(row, actor);
  }

  /** Saves a server's settings and, when given, which bots can use it, in one transaction. */
  async function updateMcpServer(
    actor: Actor,
    input:
      | {
          id: string;
          config: McpServerConfigInput;
          expectedRevision?: number;
          card?: RpcInput<"mcp/servers/connect">["card"];
        }
      | { id: string; secret: string },
    access?: { allBots: boolean; botIds: string[] },
  ) {
    const viewer = await mcpViewer(deps.prisma, actor, deps.env.webOrigin);
    const managed = personalOrManagedOrganizationItemIn(actor, viewer.managedOrganizationId);
    const expectedRevision = "config" in input ? input.expectedRevision : undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const { existing, existingSecret } = await deps.prisma.$transaction(async (tx) => {
        const existing = await tx.mcpServer.findFirst({
          where: { id: input.id, ...managed },
        });
        if (!existing) throw new IsolationError();
        if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
          throw new ClientError(
            "CONFLICT",
            "This server changed. Reopen it to edit credential files.",
          );
        }
        const existingSecret = existing.secretId
          ? await tx.secret.findFirst({
              where: {
                id: existing.secretId,
                ...serverSecretIn(actor),
              },
            })
          : null;
        return { existing, existingSecret };
      });
      const {
        material: existingMaterial,
        malformed: malformedSecret,
        loadFailure,
      } = await readMcpSecretMaterial(deps.secrets, existingSecret);
      const config =
        "config" in input
          ? accounts.withAccountAddress(existing, input.config)
          : {
              slug: existing.slug,
              name: existing.name,
              description: existing.description,
              enabled: existing.enabled,
              verbatimResults: existing.verbatimResults,
              transport: existing.transport as "streamable_http" | "sse",
              endpoint: existing.endpoint!,
              headers: (existingMaterial.headers ?? {}) as Record<string, string>,
              secret: input.secret,
            };
      if (!("config" in input) && existing.transport === "stdio") {
        throw new ORPCError("BAD_REQUEST", { message: "A remote MCP server is required" });
      }
      const nextEndpoint = "endpoint" in config ? config.endpoint : null;
      // Spellings of one URL, such as with and without a trailing slash, are one endpoint.
      const endpointChanged =
        existing.endpoint &&
        nextEndpoint &&
        URL.canParse(existing.endpoint) &&
        URL.canParse(nextEndpoint)
          ? new URL(existing.endpoint).href !== new URL(nextEndpoint).href
          : existing.endpoint !== nextEndpoint;
      const commandChanged = existing.command !== ("command" in config ? config.command : null);
      if (endpointChanged && nextEndpoint) {
        await assertMcpRemoteEndpoint(nextEndpoint, deps);
        if (!existing.organizationId)
          await assertNotInOrganization(deps.prisma, actor, nextEndpoint, existing.id);
      }
      if (config.transport === "stdio") {
        await assertMcpStdioCommand(config.command, actor, deps);
        await assertMcpRemoteEndpoint(config.oauthClient?.authorizationServer, deps);
      } else if (existing.transport === "stdio") {
        await assertMcpStdioAdmin(actor, deps);
      }
      existingMaterial.args ??= legacyMcpArgs(existing.args);
      const built = buildMcpUpdateMaterial(existingMaterial, config, {
        clearOAuth: endpointChanged,
        endpointChanged,
        commandChanged,
      });
      // A malformed credential must not stay attached to a new endpoint.
      const update: typeof built =
        malformedSecret && endpointChanged && built.action === "keep"
          ? { action: "store", material: {} }
          : built;
      const moves = mcpUpdateMoves(existing, existingMaterial, config, update, endpointChanged);
      // Without the stored credential, a move, a header edit, or a new one would lose what it
      // keeps; only clearing it can go ahead.
      if (
        loadFailure !== undefined &&
        (endpointChanged ||
          update.action === "store" ||
          ("headers" in config && Object.keys(config.headers).length > 0)) &&
        !("clearCredential" in config && config.clearCredential)
      )
        throw loadFailure;
      if (update.action === "store" && config.transport === "stdio") {
        await assertMcpRemoteEndpoint(update.material.oauthClient?.authorization_server, deps);
        assertMcpOAuthTemplates(
          update.material.env ?? {},
          update.material.files ?? {},
          Boolean(update.material.oauthClient),
        );
      }
      const clearing = update.action === "store" && Object.keys(update.material).length === 0;
      const material = update.action === "store" && !clearing ? update.material : null;
      const {
        moves: accountMoves,
        stored,
        written,
      } = await accounts.prepareSave(deps, actor, {
        existing,
        config,
        endpointChanged,
        material,
      });
      const row = await persistPreparedSecret(deps.prisma, deps.secrets, written, () =>
        // Read committed sees the previous advisory lock holder’s policy, names and endpoints.
        deps.prisma.$transaction(async (tx) => {
          // A rename claims a name; availability changes take that lock before the secret,
          // so this takes it first too and the two can never wait on each other.
          if (config.slug !== existing.slug && !existing.organizationId)
            await lockOwner(tx, actor.userId, "names:mcpServer");
          if (existing.organizationId && endpointChanged && nextEndpoint) {
            await lockOwner(tx, existing.organizationId, "mcp-endpoints");
            await assertNotInOrganization(tx, actor, nextEndpoint, existing.id);
          }
          // After the owner locks, as a create takes them before the Space policy's.
          const toolKeys = accounts.movedToolKeys(existing, accountMoves);
          if (moves) await assertOwnsSpacesAllowing(tx, actor.userId, toolKeys);
          if ("card" in input && input.card) {
            await lockSpacePolicy(tx, actor.spaceId);
            await assertMcpConnectionAllowed(tx, actor, existing);
          }
          if (access && !access.allBots) await lockMcpAssignments(tx, actor);
          await accounts.lockServerAndMoves(tx, actor, input.id, accountMoves);
          const current = await tx.mcpServer.findFirst({
            where: { id: input.id, ...managed },
          });
          if (!current) throw new IsolationError();
          if (moves || material) await assertMcpOrganizationPolicy(tx, actor, current);
          if (
            current.revision !== existing.revision ||
            current.secretId !== existing.secretId ||
            current.endpoint !== existing.endpoint
          )
            return null;
          if (current.secretId)
            await tx.$queryRaw`SELECT id FROM secrets WHERE id = ${current.secretId} FOR UPDATE`;
          const secret = current.secretId
            ? await tx.secret.findFirst({
                where: {
                  id: current.secretId,
                  ...serverSecretIn(actor),
                },
              })
            : null;
          if (secret?.ciphertext !== existingSecret?.ciphertext) return null;
          const moved = await accounts.applyMoves(tx, actor, existing.id, accountMoves);
          if (!moved) return null;
          // An organization's names are unique within it, which its own index holds.
          if (config.slug !== current.slug && current.spaceId)
            await assertNameFreeWhereAvailable(
              tx,
              "mcpServer",
              actor,
              config.slug,
              await serverAvailability(tx, { ...current, spaceId: current.spaceId }),
              current.id,
            );
          if (stored) {
            await tx.secret.create({
              data: {
                id: stored.id,
                ...(await serverSecretOwner(tx, current, actor)),
                kind: "mcp",
                ciphertext: stored.ciphertext,
              },
            });
          }
          const updated = await tx.mcpServer.update({
            where: { id: existing.id },
            data: {
              slug: config.slug,
              name: config.name,
              description: config.description,
              transport: config.transport,
              endpoint: nextEndpoint,
              command: "command" in config ? config.command : null,
              args: [],
              hasArgs: update.action === "store" && Boolean(update.material.args?.length),
              env: ("env" in config
                ? Object.fromEntries(Object.keys(config.env).map((key) => [key, true]))
                : {}) as Prisma.InputJsonValue,
              // Omitted files are kept in the material, so the keys follow it.
              ...(update.action === "store"
                ? {
                    files: Object.fromEntries(
                      Object.keys(update.material.files ?? {}).map((key) => [key, true]),
                    ) as Prisma.InputJsonValue,
                  }
                : {}),
              // A stored material can drop headers the update sent, so the keys follow it.
              headers: ("headers" in config
                ? Object.fromEntries(
                    Object.keys(
                      update.action === "store"
                        ? (update.material.headers ?? {})
                        : endpointChanged
                          ? Object.fromEntries(
                              Object.entries(config.headers).filter(([, value]) => value),
                            )
                          : (existingMaterial.headers ?? {}),
                    ).map((key) => [key, true]),
                  )
                : {}) as Prisma.InputJsonValue,
              enabled: config.enabled,
              verbatimResults: config.verbatimResults,
              // An organization's server is for every agent.
              ...(access && !current.organizationId ? { allBots: access.allBots } : {}),
              revision: { increment: 1 },
              // The old verdict is about the old config.
              healthStatus: "unknown",
              healthMessage: null,
              healthToolCount: null,
              healthCheckedAt: null,
              ...(stored ? { secretId: stored.id } : clearing ? { secretId: null } : {}),
            },
          });
          // The server row is locked before the thread, as in account creation and deletion.
          if ("card" in input && input.card)
            await accounts.checkAppAccount(tx, actor, input.card, updated.id, updated.endpoint);
          if ((stored || clearing) && existing.secretId)
            await tx.secret.deleteMany({
              where: {
                id: existing.secretId,
                ...serverSecretIn(actor),
              },
            });
          // Under allBots the assignments stay as they were, so choosing agents again restores them.
          const seqs =
            access && !access.allBots && !current.organizationId
              ? await chooseMcpServerBots(tx, actor, existing.id, access.botIds)
              : [];
          return { updated, seqs, moved };
        }, THREAD_LOCK_TRANSACTION_OPTIONS),
      ).catch((error: unknown) => {
        // An organization's names are held by its index, so a rename onto one fails there.
        if (isUniqueViolation(error))
          throw new ClientError("CONFLICT", "An MCP server with that name already exists.");
        throw error;
      });
      if (row) {
        for (const event of row.seqs) await deps.events.notify(event.threadId, event.seq);
        await accounts.probeMoved(deps.prisma, row.moved, actor, async (account, owner) =>
          beginMcpProbe(account, owner, await mcpOAuth.summaryFor(account, owner)),
        );
        const oauth = await mcpOAuth.summaryFor(row.updated, actor);
        // Saved already: a check that fails to start must not fail the save.
        const probe = beginMcpProbe(row.updated, actor, oauth);
        const shown = await bestEffort("probe a saved MCP server", probe);
        return mcpServerDto(shown ?? row.updated, oauth, viewer);
      }
    }
    throw new ORPCError("CONFLICT", { message: "MCP credentials changed; retry" });
  }

  /** Starts a sign-in on the registered web callback; `botId` gets the server once it finishes. */
  async function beginMcpOAuth(actor: Actor, input: RpcInput<"mcp/oauth/begin">) {
    const expectedRedirect = mcpOAuthCallbackUri(deps.env.webOrigin);
    // Native clients omit the redirect; the registered web callback is always used.
    if (input.redirectUri && new URL(input.redirectUri).toString() !== expectedRedirect) {
      throw new ClientError(
        "BAD_REQUEST",
        "The sign-in address does not match this server's configuration.",
        MCP_OAUTH_REDIRECT_MISMATCH,
      );
    }
    // Only an organization's admins sign its server in; a member uses it as it is.
    const server = await deps.prisma.mcpServer.findFirst({
      where: { id: input.serverId, ...mcpServerIn(actor) },
    });
    if (server) await assertMcpConnectionAllowed(deps.prisma, actor, server);
    const appProvider = input.card?.appProvider;
    if (appProvider && input.card) {
      const card = { ...input.card, appProvider };
      await deps.prisma.$transaction(
        (tx) => accounts.checkAppAccount(tx, actor, card, input.serverId, server?.endpoint ?? null),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      );
    }
    if (server?.organizationId && !(await managesServer(actor, server.organizationId))) {
      const { status } = await mcpOAuth.summaryFor(server, actor);
      if (status === "connected") return { status: "already_connected" as const };
      // No handshake took place, so stored headers alone cannot confirm a chat request.
      if (status === "none" && !appProvider)
        return { status: "authorization_not_requested" as const };
      throw new OrganizationAdminRequiredError();
    }
    try {
      return await mcpOAuth.begin({
        ...input,
        redirectUri: expectedRedirect,
        spaceId: actor.spaceId,
        userId: actor.userId,
      });
    } catch (error) {
      if (
        error instanceof McpOAuthClientRequiredError ||
        error instanceof McpOAuthUnsupportedAuthError
      ) {
        await recordMcpServerHealth(
          deps.prisma,
          input.serverId,
          { status: "error", message: error.message },
          error instanceof McpOAuthClientRequiredError ? error.revision : server?.revision,
        );
        signalCapabilitiesChange(deps.prisma, deps.events, actor.spaceId, server?.organizationId);
      }
      throw error;
    }
  }

  async function managesServer(actor: Actor, organizationId: string): Promise<boolean> {
    return (await managedOrganizationId(deps.prisma, actor)) === organizationId;
  }

  const accountRoutes = accounts.mcpServerAccountRoutes(ctx);
  const defaultClientDeps = { ...deps, defaults: mcpOAuthDefaults };

  return {
    mcp: {
      servers: {
        addAccount: accountRoutes.addAccount,
        spaceAccess: authed.mcp.servers.spaceAccess.handler(({ context }) =>
          organizationServerAccess(deps.prisma, context.actor),
        ),
        list: authed.mcp.servers.list.handler(async ({ context }) => {
          const rows = await deps.prisma.mcpServer.findMany({
            where: mcpServerIn(context.actor),
            include: { availableIn: AVAILABILITY_SELECT },
            orderBy: [{ name: "asc" }, { createdAt: "asc" }],
          });
          const viewer = await mcpViewer(deps.prisma, context.actor, deps.env.webOrigin);
          const secretIds = rows.flatMap((row) => (row.secretId ? [row.secretId] : []));
          const secrets = secretIds.length
            ? await deps.prisma.secret.findMany({
                where: {
                  id: { in: secretIds },
                  ...serverSecretIn(context.actor),
                },
                select: { id: true, ciphertext: true },
              })
            : [];
          const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
          return filterValidMcpServerDtos(
            await Promise.all(
              rows.map(async (row) =>
                mcpServerDto(
                  row,
                  await mcpOAuth.summaryForCiphertext(
                    row.secretId ? ciphertextById.get(row.secretId) : undefined,
                    row.secretId ?? undefined,
                    row.endpoint,
                  ),
                  viewer,
                ),
              ),
            ),
          );
        }),
        create: authed.mcp.servers.create.handler(({ context, input }) =>
          createMcpServer(context.actor, input),
        ),
        createInSpaces: authed.mcp.servers.createInSpaces.handler(({ context, input }) =>
          createMcpServer(context.actor, input.config, {
            spaceIds: [...new Set(input.spaceIds)],
            botIds: input.access.allBots ? undefined : input.access.botIds,
          }),
        ),
        createForBots: authed.mcp.servers.createForBots.handler(({ context, input }) =>
          createMcpServer(context.actor, input.config, { botIds: input.botIds }),
        ),
        createForOrganization: authed.mcp.servers.createForOrganization.handler(
          ({ context, input }) => createMcpServer(context.actor, input, { organization: true }),
        ),
        connect: authed.mcp.servers.connect.handler(async ({ context, input }) => {
          const { actor } = context;
          const { name: _name, endpoint, account, offerSetup, ...oauth } = input;
          const server = await accountRoutes.connectServer(actor, input);
          const serverId = server.id;
          if (account?.editClient) return accounts.clientSetup(server);
          const signIn = await beginMcpOAuth(actor, {
            serverId,
            expectedEndpoint: endpoint,
            ...oauth,
            botId: input.card ? undefined : input.botId,
          }).catch((error) => {
            if (
              offerSetup &&
              error instanceof McpOAuthClientRequiredError &&
              server.manageable &&
              !server.organization
            )
              return accounts.clientSetup(server, error.authorizationServer);
            throw error;
          });
          if ("setupRequired" in signIn) return signIn;
          if (signIn.status !== "authorization_required" && input.card) {
            if (await accounts.finishAppOAuth(ctx, actor, serverId, input.card, signIn.status))
              return { server, signIn: { status: "already_connected" as const } };
          } else if (!input.card && signIn.status !== "authorization_required" && input.botId)
            await approveMcpAssignment(actor, { botId: input.botId, serverId });
          return { server, signIn };
        }),
        update: authed.mcp.servers.update.handler(({ context, input }) =>
          updateMcpServer(context.actor, input),
        ),
        /** A separate procedure, so a server too old to save access rejects it before saving the settings. */
        save: authed.mcp.servers.save.handler(({ context, input }) =>
          updateMcpServer(context.actor, input, input.access),
        ),
        reveal: authed.mcp.servers.reveal.handler(async ({ context, input }) => {
          const revealed = await revealMcpCredential(deps, context.actor, input.id);
          await recordSecurityEvent({
            type: "credential.revealed",
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            metadata: {
              procedure: "mcp.servers.reveal",
              kind: "mcp_server",
              mcpServerId: input.id,
            },
          });
          return revealed;
        }),
        test: authed.mcp.servers.test.handler(async ({ context, input }) => {
          const { actor } = context;
          const scopeFor = (organizationId: string | null) => ({
            id: input.id,
            ...personalOrManagedOrganizationItemIn(actor, organizationId),
          });
          const server = await ctx.managedMcpServer(actor, input.id);
          if (!server) throw new IsolationError();
          const oauth = await mcpOAuth.summaryFor(server, actor);
          let healthUpdate: McpServerProbe | undefined;
          if (!deps.mcp) {
            healthUpdate = {
              status: "error",
              message: "This server cannot be checked from here.",
            };
          } else if (await mcpAwaitsOAuth(server, actor, oauth)) {
            healthUpdate = { status: "unknown", message: MCP_OAUTH_PENDING_MESSAGE };
          } else {
            const probe = await probeMcpServer(server, actor, { recordHealth: false, oauth });
            if (probe.status !== "unknown") healthUpdate = probe;
          }
          const observedAt = healthUpdate?.observedAt ?? new Date();
          // Management access may have changed during the probe. Hold it through the write.
          const finish = (update?: McpServerHealthUpdate) =>
            deps.prisma.$transaction(async (tx) => {
              const organizationId = server.organizationId
                ? await lockManagedOrganization(tx, actor)
                : null;
              const scope = scopeFor(organizationId);
              if (update) {
                const where = { ...scope, revision: server.revision };
                await writeMcpServerHealth(tx, where, update, observedAt);
              }
              const row = await tx.mcpServer.findFirst({ where: scope });
              if (!row) throw new IsolationError();
              return mcpServerDto(row, oauth, {
                spaceId: actor.spaceId,
                managedOrganizationId: organizationId,
                oauthRedirectUri: mcpOAuthCallbackUri(deps.env.webOrigin),
              });
            });
          try {
            return await finish(healthUpdate);
          } catch (error) {
            if (error instanceof IsolationError) throw error;
            getLogger().error("mcp server health write failed", error, {
              "mcp.server.id": server.id,
            });
            return finish();
          }
        }),
        tools: authed.mcp.servers.tools.handler(({ context, input }) =>
          ctx.listMcpPermissionTools(context.actor, input.id),
        ),
        organizationTools: authed.mcp.servers.organizationTools.handler(({ context, input }) =>
          ctx.saveOrganizationTools(context.actor, input),
        ),
        agents: authed.mcp.servers.agents.handler(async ({ context, input }) => {
          const owner = { spaceId: context.actor.spaceId, userId: context.actor.userId };
          const { server, assignments, seqs } = await withMcpApprovalTransaction(
            deps.prisma,
            async (tx) => {
              await lockMcpAssignments(tx, context.actor);
              const existing = await tx.mcpServer.findFirst({
                where: { id: input.id, ...availableInSpace(context.actor) },
                select: { id: true },
              });
              if (!existing) throw new IsolationError();
              const server = await tx.mcpServer.update({
                where: { id: existing.id },
                data: { allBots: input.allBots },
                include: { availableIn: AVAILABILITY_SELECT },
              });
              // Under allBots the assignments stay as they were, so choosing agents again restores them.
              const seqs = input.allBots
                ? []
                : await chooseMcpServerBots(tx, context.actor, server.id, input.botIds);
              // As assignments.all reads them: an archived bot's row stays but is not listed.
              const assignments = await tx.botMcpServer.findMany({
                where: { ...owner, serverId: server.id, bot: { archivedAt: null } },
                orderBy: { createdAt: "asc" },
              });
              return { server, assignments, seqs };
            },
          );
          for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
          const oauth = await mcpOAuth.summaryFor(server, context.actor);
          return {
            server: mcpServerDto(
              server,
              oauth,
              await mcpViewer(deps.prisma, context.actor, deps.env.webOrigin),
            ),
            assignments: assignments.map(mcpAssignmentDto),
          };
        }),
        remove: authed.mcp.servers.remove.handler(async ({ context, input }) => {
          const server = await deps.prisma.mcpServer.findFirst({
            where: {
              id: input.id,
              ...personalOrManagedOrganizationItemIn(
                context.actor,
                await managedOrganizationId(deps.prisma, context.actor),
              ),
            },
            select: { id: true, secretId: true, organizationId: true },
          });
          if (!server) throw new IsolationError();
          // Assignments cascade; the encrypted credential must go with the server.
          // Cards are closed first, including ones that were never assigned.
          const seqs = await withMcpApprovalTransaction(deps.prisma, (tx) =>
            removeMcpServersInTransaction(tx, context.actor, [server]),
          );
          for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
          return { ok: true as const };
        }),
      },
      // Any bot in the space can use the member's own servers; servers and assignments stay personal.
      assignments: {
        all: authed.mcp.assignments.all.handler(async ({ context }) => {
          const rows = await deps.prisma.botMcpServer.findMany({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              bot: { archivedAt: null },
              server: mcpServerIn(context.actor),
            },
            orderBy: { createdAt: "asc" },
          });
          return rows.map(mcpAssignmentDto);
        }),
        list: authed.mcp.assignments.list.handler(async ({ context, input }) => {
          if (!(await canViewBot(deps.prisma, context.actor, input.botId)))
            throw new IsolationError();
          const rows = await deps.prisma.botMcpServer.findMany({
            where: {
              botId: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              server: mcpServerIn(context.actor),
            },
            orderBy: { createdAt: "asc" },
          });
          return rows.map(mcpAssignmentDto);
        }),
        approve: authed.mcp.assignments.approve.handler(({ context, input }) =>
          approveMcpAssignment(context.actor, input),
        ),
        dismiss: authed.mcp.assignments.dismiss.handler(async ({ context, input }) => {
          // Not now resolves the card only. Assignments are never touched
          // here: a stale card must not delete a live connection, and server
          // removal belongs to the MCP settings surface.
          await resolveMcpApprovalCards(onboardingDeps, context.actor, {
            botId: input.botId,
            serverId: input.serverId,
            status: "dismissed",
            threadId: input.threadId,
            messageId: input.messageId,
          });
          return { ok: true as const };
        }),
        replace: authed.mcp.assignments.replace.handler(async ({ context, input }) => {
          const { rows, seqs } = await withMcpApprovalTransaction(deps.prisma, async (tx) => {
            const bot = await assertEditableBotInSpace(tx, context.actor, input.botId, {
              ignorePrivateMode: true,
            });
            await lockMcpAssignments(tx, context.actor);
            const serverIds = input.assignments.map(({ serverId }) => serverId);
            await lockApprovalServers(tx, context.actor, serverIds);
            const servers = await tx.mcpServer.findMany({
              where: {
                id: { in: serverIds },
                ...mcpServerIn(context.actor),
              },
              select: { id: true },
            });
            if (servers.length !== serverIds.length) throw new IsolationError();
            const previous = await tx.botMcpServer.findMany({
              where: {
                botId: bot.id,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
              select: { serverId: true },
            });
            const nextIds = new Set(serverIds);
            const removed = previous
              .map((row) => row.serverId)
              .filter((serverId) => !nextIds.has(serverId));
            const seqs = await revertConnectedMcpApprovals(
              tx,
              context.actor,
              removed.map((serverId) => ({ botId: bot.id, serverId })),
            );
            await tx.botMcpServer.deleteMany({
              where: {
                botId: bot.id,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
            });
            if (input.assignments.length)
              await tx.botMcpServer.createMany({
                data: input.assignments.map((assignment) => ({
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                  botId: bot.id,
                  serverId: assignment.serverId,
                  allowAllTools: assignment.allowAllTools,
                  allowedTools: assignment.allowedTools as Prisma.InputJsonValue,
                })),
              });
            const rows = await tx.botMcpServer.findMany({
              where: {
                botId: bot.id,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
              orderBy: { createdAt: "asc" },
            });
            return { rows, seqs };
          });
          for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
          return rows.map(mcpAssignmentDto);
        }),
      },
      oauth: {
        sessionSpace: accountRoutes.sessionSpace,
        begin: authed.mcp.oauth.begin.handler(async ({ context, input: { card, ...input } }) => {
          if (card && !card.appProvider)
            await checkMcpSignInCard(onboardingDeps, context.actor, {
              ...card,
              serverId: input.serverId,
            });
          const botId = card ? undefined : input.botId;
          const result = await beginMcpOAuth(context.actor, {
            ...input,
            botId,
            card: card?.appProvider || input.client === "exact" ? card : undefined,
          });
          // Browser callbacks use the bot saved on the OAuth session. An existing grant has no callback.
          if (card?.appProvider && result.status !== "authorization_required") {
            if (
              await accounts.finishAppOAuth(ctx, context.actor, input.serverId, card, result.status)
            )
              return { status: "already_connected" as const };
          } else if (botId && result.status === "already_connected")
            await approveMcpAssignment(context.actor, { botId, serverId: input.serverId });
          return result;
        }),
        complete: authed.mcp.oauth.complete.handler(async ({ context, input }) => {
          const { serverId, revision, botId, card } = await mcpOAuth.complete({
            ...input,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            checkServer: (id) => assertMcpServerAllowed(deps.prisma, context.actor, id),
            allowServer: (tx, id) => allowSignedInMcpServer(tx, context.actor, id),
          });
          // A dismissed, deleted or inaccessible card no longer authorizes an assignment.
          // A retry after any other failure finds the server connected and can approve again.
          const approval = card ?? (botId ? { botId } : undefined);
          let cardError: string | undefined;
          if (card?.appProvider)
            cardError = await accounts.completeAppOAuth(
              ctx,
              context.actor,
              serverId,
              card,
              revision,
            );
          else if (approval)
            await approveMcpAssignment(context.actor, { ...approval, serverId }).catch((error) => {
              if (!(error instanceof IsolationError)) throw error;
            });
          // A check from before the sign-in would otherwise still read as failing. Only this
          // sign-in's revision: an edit since then has its own health and its own check.
          await recordMcpServerHealth(
            deps.prisma,
            serverId,
            { status: "unknown", message: null },
            revision,
          );
          signalCapabilitiesChange(deps.prisma, deps.events, context.actor.spaceId);
          // The account is connected now: check the server so it shows ok/error.
          void (async () => {
            const server = await deps.prisma.mcpServer.findFirst({
              where: { id: serverId, revision, ...mcpServerIn(context.actor) },
            });
            if (server)
              await beginMcpProbe(
                server,
                context.actor,
                await mcpOAuth.summaryFor(server, context.actor),
              );
          })().catch((error) => getLogger().error("mcp server probe after oauth failed", error));
          return { ok: true as const, ...(cardError ? { cardError } : {}) };
        }),
        disconnect: authed.mcp.oauth.disconnect.handler(async ({ context, input }) => {
          const server = await deps.prisma.mcpServer.findFirst({
            where: { id: input.serverId, ...mcpServerIn(context.actor) },
            select: { organizationId: true },
          });
          if (
            server?.organizationId &&
            !(await managesServer(context.actor, server.organizationId))
          )
            throw new OrganizationAdminRequiredError();
          const revision = await mcpOAuth.disconnect({
            ...input,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          });
          // A health check from before the disconnect would otherwise still read as connected.
          // Only this disconnect's revision: a sign-in since then has its own health.
          if (revision !== undefined)
            await recordMcpServerHealth(
              deps.prisma,
              input.serverId,
              { status: "unknown", message: MCP_OAUTH_PENDING_MESSAGE },
              revision,
            );
          return { ok: true as const };
        }),
      },
      defaultClients: {
        get: authed.mcp.defaultClients.get.handler(({ context }) =>
          getMcpDefaultClients(defaultClientDeps, context.actor),
        ),
        save: authed.mcp.defaultClients.save.handler(({ context, input }) =>
          saveMcpDefaultClient(defaultClientDeps, context.actor, input),
        ),
        remove: authed.mcp.defaultClients.remove.handler(({ context, input }) =>
          removeMcpDefaultClient(defaultClientDeps, context.actor, input.issuer),
        ),
      },
    },
  };
}
