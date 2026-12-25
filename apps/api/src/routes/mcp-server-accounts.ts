import { createHash } from "node:crypto";
import { lockMcpOAuthMaterial, mcpToolName, persistPreparedSecret } from "@rakazo/adapters";
import type { Actor, McpServer, McpServerAccountInput, RpcInput } from "@rakazo/contracts";
import {
  connectionToolRuleValue,
  McpServerConfigInput,
  parseConnectionToolRuleValue,
} from "@rakazo/contracts";
import {
  ClientError,
  customMcpServerInput,
  deriveMcpSlug,
  MCP_PRESET_CONNECTOR_ID,
  mcpPresetForBlock,
  mcpPresetForEndpoint,
  normalizeMcpEndpoint,
  requiresMcpAccessReview,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  allowConnectedTool,
  appendEventInTransaction,
  assertMcpConnectionAllowed,
  assertMcpOrganizationPolicy,
  assertNameFreeWhereAvailable,
  assertThreadVisible,
  changeMessageBlocks,
  IsolationError,
  isUniqueViolation,
  lockOwner,
  lockSpacePolicy,
  mcpServerIn,
  mcpServerToolKeys,
  NameTakenError,
  organizationMcpServerWhere,
  personalOrOrganizationItemIn,
  runAsSystem,
  runAsSystemInTransaction,
  runAsTenant,
  serverSecretOwner,
  spaceAvailability,
  spacePaused,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging/best-effort";
import { markAppConnected } from "../account/onboarding.js";
import { AppCardChangedError } from "../integrations/assign-mcp-server.js";
import type { McpMaterialUpdate, McpSecretMaterial } from "../integrations/mcp-material.js";
import { buildMcpUpdateMaterial } from "../integrations/mcp-material.js";
import { mcpServerDto, mcpViewer } from "../integrations/mcp-servers.js";
import type { RouterDeps } from "../router.js";
import { signalCapabilitiesChange } from "../spaces/organization-capabilities.js";
import type { RouterContext } from "./context.js";
import { computerContext } from "./shared.js";

export const REVIEW_MCP_ACCESS =
  "Review who can use this connection in Integrations before signing in.";

export function needsDirectAccessReview(
  row: Pick<McpServerRow, "endpoint" | "organizationId" | "spaceId" | "allBots" | "allSpaces"> & {
    availableIn: { spaceId: string }[];
  },
) {
  return (
    mcpPresetForEndpoint(row.endpoint)?.directSignIn &&
    requiresMcpAccessReview({
      organization: Boolean(row.organizationId),
      allBots: row.allBots,
      availability: spaceAvailability(row),
    })
  );
}

export function clientSetup(server: McpServer, issuer?: string) {
  if (!server.manageable || server.organization) throw new IsolationError();
  return {
    server: issuer ? { ...server, oauthAuthorizationServer: issuer } : server,
    setupRequired: true,
    signIn: { status: "authorization_not_requested" as const },
  };
}

/** Resolve the exact sign-in from the server callback, even if OAuth replaced the chat tab. */
export async function finishAppOAuth(
  ctx: RouterContext,
  actor: Actor,
  serverId: string,
  card: NonNullable<RpcInput<"mcp/oauth/begin">["card"]>,
  result: number | "already_connected" | "authorization_not_requested",
) {
  const revision = typeof result === "number" ? result : undefined;
  if (!card.appProvider) throw new IsolationError();
  await assertThreadVisible(ctx.deps.prisma, actor, card.threadId);
  const server = await ctx.deps.prisma.mcpServer.findFirst({
    where: { id: serverId, revision, enabled: true, ...mcpServerIn(actor) },
  });
  if (!server) throw new AppCardChangedError();
  const summary = await ctx.mcpOAuth.summaryFor(server, actor);
  if (result === "authorization_not_requested") {
    if (!summary.hasBearerToken && !summary.hasRequestHeaders) return false;
  } else if (summary.status !== "connected")
    throw new ClientError("CONFLICT", "Sign in to this account before continuing.");
  await markAppConnected(
    ctx.onboardingDeps,
    actor,
    card.botId,
    card.appProvider,
    MCP_PRESET_CONNECTOR_ID,
    card.threadId,
    card.messageId,
    undefined,
    server,
  );
  return true;
}

export async function completeAppOAuth(
  ctx: RouterContext,
  actor: Actor,
  serverId: string,
  card: NonNullable<RpcInput<"mcp/oauth/begin">["card"]>,
  revision: number,
) {
  try {
    await finishAppOAuth(ctx, actor, serverId, card, revision);
  } catch (error) {
    // The grant is committed. A stale chat must not turn a successful browser callback into a failure.
    if (!(error instanceof AppCardChangedError || error instanceof IsolationError)) throw error;
    return "Signed in, but the chat card is no longer available for this account. Ask for a new connection card.";
  }
}

const ACCOUNT_COPY_REASON = "copy the member's own bots and tool rules to their new MCP account";

const shortHash = (value: string, length: number) =>
  createHash("sha256").update(value).digest("hex").slice(0, length);

/** The parent's slug shortened to make room for the label's, so the two never collide; once
 * shortened it keeps a hash of the whole, so parents alike only at the start stay apart. A label
 * with no Latin letters or digits gets a hash of itself, so the same label always gives the same
 * slug and a second account of that name is refused. */
export function accountSlug(parentSlug: string, label: string): string {
  const own = /[a-z0-9]/i.test(label)
    ? deriveMcpSlug(label).slice(0, 40)
    : `account-${shortHash(label.trim().normalize("NFKC").toLowerCase(), 10)}`;
  const room = 63 - own.length;
  const parent =
    parentSlug.length > room
      ? `${parentSlug.slice(0, room - 7)}-${shortHash(parentSlug, 6)}`
      : parentSlug;
  return `${parent}-${own}`;
}

/** The member's approval rules for the parent's tools, in every Space and account-wide, also
 * cover the account's tools of the same name, so a confirmation they asked for still applies.
 * Only the stricter ones: an "always allow" was given for the parent's sign-in, not this one's. */
async function copyToolRules(
  tx: Prisma.TransactionClient,
  userId: string,
  parent: { id: string; slug: string },
  account: { id: string; slug: string; name: string },
) {
  const prefix = mcpToolName(parent.slug, "").toLowerCase();
  // A tool rule names the tool; a batch action's rule names the server it runs through.
  const renamed = <T extends { matchKind: string; matchValue: string }>(rules: T[]) =>
    rules.flatMap((rule) => {
      if (rule.matchKind === "connection_tool") {
        const action = parseConnectionToolRuleValue(rule.matchValue);
        if (action?.connectionId !== parent.id) return [];
        const { connectionRevision: _, ...scoped } = action;
        const matchValue = connectionToolRuleValue({
          ...scoped,
          connectionId: account.id,
          connectionName: account.name,
        });
        return [{ ...rule, matchValue }];
      }
      if (!rule.matchValue.toLowerCase().startsWith(prefix)) return [];
      return [
        { ...rule, matchValue: mcpToolName(account.slug, rule.matchValue.slice(prefix.length)) },
      ];
    });
  const select = { effect: true, matchKind: true, matchValue: true } as const;
  const stricter = {
    matchKind: { in: ["tool", "connection_tool"] },
    effect: { not: "always_allow" },
  };
  const [spaceRules, accountRules] = await Promise.all([
    tx.actionApprovalRule.findMany({
      where: { createdByUserId: userId, ...stricter },
      select: { ...select, spaceId: true, createdByUserId: true },
    }),
    tx.userActionApprovalRule.findMany({
      where: { userId, ...stricter },
      select: { ...select, userId: true },
    }),
  ]);
  await tx.actionApprovalRule.createMany({ data: renamed(spaceRules), skipDuplicates: true });
  await tx.userActionApprovalRule.createMany({ data: renamed(accountRules), skipDuplicates: true });
}

/** Another account of the member's own remote server: the same address, Spaces and bots, with
 * its own OAuth client, headers and sign-in. Its name gives its tools names of their own. */
export function mcpServerAccountRoutes(ctx: RouterContext) {
  const { deps, authed, prepareMcpServer, insertMcpServer, announceMcpServer } = ctx;

  async function addAccount(
    actor: Actor,
    input: Omit<McpServerAccountInput, "name"> & { name: string | null },
  ) {
    const ownParent = {
      id: input.id,
      ...personalOrOrganizationItemIn(actor),
      userId: actor.userId,
    };
    const parent = await deps.prisma.mcpServer.findFirst({ where: ownParent });
    if (!parent) throw new IsolationError();
    await assertMcpOrganizationPolicy(deps.prisma, actor, parent);
    // A plugin's server is removed and placed with the plugin, which knows nothing of accounts.
    if (parent.transport === "stdio" || !parent.endpoint || parent.accountOfId || parent.installId)
      throw new ClientError("BAD_REQUEST", "This MCP server cannot have other accounts.");
    // Kept in the parent's Space, so a Space transfer never splits an account from its server.
    if (parent.spaceId !== actor.spaceId)
      throw new ClientError(
        "BAD_REQUEST",
        "Add accounts to this MCP server from the Space it was added in.",
      );
    const matchesExpected = (server: { endpoint: string | null; transport: string }) =>
      (!input.expectedTransport || server.transport === input.expectedTransport) &&
      (!input.expectedEndpoint ||
        normalizeMcpEndpoint(server.endpoint) === normalizeMcpEndpoint(input.expectedEndpoint));
    if (!matchesExpected(parent)) throw new ClientError("CONFLICT", ACCOUNT_ADDRESS_CHANGED);
    const accountConfig = (server: typeof parent, label: string) =>
      McpServerConfigInput.parse({
        slug: accountSlug(server.slug, label),
        name: `${server.name.slice(0, 117 - label.length).trim()} (${label})`,
        description: server.description,
        transport: server.transport,
        endpoint: server.endpoint,
        verbatimResults: server.verbatimResults,
        // An account of a disabled server stays off until the user turns it on.
        enabled: server.enabled,
        headers: input.headers,
        oauthClient: input.oauthClient,
      });
    const config = accountConfig(parent, input.name ?? "2");
    const stored = await prepareMcpServer(actor, config);
    const { row, event } = await persistPreparedSecret(
      deps.prisma,
      deps.secrets,
      stored ?? undefined,
      () =>
        deps.prisma.$transaction(
          async (tx) => {
            // Names, Space policy, then the server's material and row, so this stays in lock order
            // with policy saves (policy -> tool slots) and address moves (names -> tool slots -> material).
            await lockOwner(tx, actor.userId, "names:mcpServer");
            await lockSpacePolicy(tx, actor.spaceId);
            await lockMcpOAuthMaterial(tx, parent.id);
            await tx.$queryRaw`SELECT id FROM mcp_servers WHERE id = ${parent.id} FOR UPDATE`;
            // Read under the lock, so an access change saved meanwhile reaches the account.
            const current = await tx.mcpServer.findFirst({
              where: ownParent,
              include: { availableIn: AVAILABILITY_SELECT },
            });
            if (!current) throw new IsolationError();
            await assertMcpOrganizationPolicy(tx, actor, current);
            if (
              current.spaceId !== parent.spaceId ||
              current.slug !== parent.slug ||
              current.transport !== parent.transport ||
              current.endpoint !== parent.endpoint
            )
              throw new ClientError(
                "CONFLICT",
                !matchesExpected(current)
                  ? ACCOUNT_ADDRESS_CHANGED
                  : "This MCP server changed. Try again.",
              );
            // Adding an account from chat copies the parent's access before OAuth starts.
            if (input.card && needsDirectAccessReview(current))
              throw new ClientError("CONFLICT", REVIEW_MCP_ACCESS);
            let label = input.name;
            if (label === null) {
              const visible = await tx.mcpServer.findMany({
                where: personalOrOrganizationItemIn(actor),
                select: { slug: true },
              });
              const taken = new Set(visible.map((row) => row.slug));
              for (let number = 2; ; number++) {
                const slug = accountSlug(current.slug, String(number));
                if (taken.has(slug)) continue;
                // A server in another Space can also overlap this account's availability.
                try {
                  await assertNameFreeWhereAvailable(
                    tx,
                    "mcpServer",
                    actor,
                    slug,
                    spaceAvailability(current),
                  );
                  label = String(number);
                  break;
                } catch (error) {
                  if (!(error instanceof NameTakenError)) throw error;
                }
              }
            }
            const row = await insertMcpServer(tx, actor, accountConfig(current, label), stored, {
              // The account is where its parent is and keeps the parent's bots and tool limits.
              availability: spaceAvailability(current),
              allBots: current.allBots,
              accountOfId: current.id,
            });
            // A Space allows a server by its id, so an account is a new tool there, like a new server.
            const direct = input.card && mcpPresetForEndpoint(row.endpoint)?.directSignIn;
            if (direct) await assertMcpConnectionAllowed(tx, actor, row);
            else await allowConnectedTool(tx, actor, mcpServerToolKeys(row));
            // The account reaches every Space its parent does, so the member's own bots and
            // rules there come along, not just the ones this Space's row security shows.
            await runAsSystemInTransaction(tx, ACCOUNT_COPY_REASON, async () => {
              // A server open to every bot still holds a bot's own tool limits in its assignment, and an
              // archived bot keeps its own for when it is restored.
              // A new account from a direct chat sign-in belongs only to the requesting
              // bot, assigned after approval. Keep the stricter tool rules in either case.
              const assignments = direct
                ? []
                : await tx.botMcpServer.findMany({
                    where: { userId: actor.userId, serverId: current.id },
                    select: { spaceId: true, botId: true, allowAllTools: true, allowedTools: true },
                  });
              await tx.botMcpServer.createMany({
                data: assignments.map((assignment) => ({
                  ...assignment,
                  allowedTools: assignment.allowedTools as Prisma.InputJsonValue,
                  userId: actor.userId,
                  serverId: row.id,
                })),
                skipDuplicates: true,
              });
              await copyToolRules(tx, actor.userId, current, row);
            });
            const event = input.card
              ? await bindAccountToCard(tx, actor, input.card, current, row.id)
              : null;
            return { row, event };
          },
          input.card ? THREAD_LOCK_TRANSACTION_OPTIONS : undefined,
        ),
    ).catch((error: unknown) => {
      // The slug comes from the name, so this account's name is already taken.
      if (isUniqueViolation(error))
        throw new ClientError("CONFLICT", "An MCP server with that name already exists.");
      throw error;
    });
    signalCapabilitiesChange(deps.prisma, deps.events, actor.spaceId);
    if (event && input.card)
      await bestEffort("notify account card", deps.events.notify(input.card.threadId, event.seq));
    return announceMcpServer(row, actor);
  }

  async function connectServer(
    actor: Actor,
    { name, endpoint: address, account, card }: RpcInput<"mcp/servers/connect">,
  ) {
    if (card && account?.addName === undefined)
      await deps.prisma.$transaction(
        (tx) => checkAppAccount(tx, actor, card, account?.id, address),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      );
    if (account) {
      if (!card) throw new ClientError("BAD_REQUEST", "Choose an account from a connection card.");
      if (account.addName !== undefined)
        return addAccount(actor, {
          id: account.id,
          name: account.addName,
          headers: {},
          expectedEndpoint: address,
          card: { threadId: card.threadId, messageId: card.messageId },
        });
      const row = await deps.prisma.mcpServer.findFirst({
        where: {
          id: account.id,
          ...personalOrOrganizationItemIn(actor),
          userId: actor.userId,
          enabled: true,
        },
        include: { availableIn: AVAILABILITY_SELECT },
      });
      if (!row || normalizeMcpEndpoint(row.endpoint) !== normalizeMcpEndpoint(address))
        throw new AppCardChangedError();
      await assertMcpConnectionAllowed(deps.prisma, actor, row);
      return mcpServerDto(
        row,
        await ctx.mcpOAuth.summaryFor(row, actor),
        await mcpViewer(deps.prisma, actor, deps.env.webOrigin),
      );
    }
    const config = McpServerConfigInput.parse(customMcpServerInput(name, address));
    // The same address in another form ("https://host/" for "https://host") is the same server.
    const endpoint = new URL(address).href;
    const stored = await prepareMcpServer(actor, config);
    const { row, created } = await persistPreparedSecret(
      deps.prisma,
      deps.secrets,
      stored ?? undefined,
      () =>
        deps.prisma.$transaction(async (tx) => {
          // Two connects to the same new address share one server.
          await lockOwner(tx, actor.userId, "mcp-connect");
          // The organization's server at this address counts as added; an account never
          // stands in for the server the member chose.
          const rows = await tx.mcpServer.findMany({
            where: {
              ...mcpServerIn(actor),
              enabled: true,
              endpoint: { not: null },
              accountOfId: null,
              AND: [organizationMcpServerWhere(actor.spaceId)],
            },
            include: { availableIn: AVAILABILITY_SELECT },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          });
          const existing = rows.find((row) => normalizeMcpEndpoint(row.endpoint) === endpoint);
          const direct = mcpPresetForEndpoint(endpoint)?.directSignIn;
          // Direct sign-in skips the access form. The user chooses bots after sign-in,
          // or a chat card assigns just its own bot when the grant completes.
          const row =
            existing ??
            (await insertMcpServer(
              tx,
              actor,
              config,
              stored,
              direct
                ? { availability: { allSpaces: false, spaceIds: [actor.spaceId] }, allBots: false }
                : { everywhere: true },
            ));
          // Only a successful sign-in may add this tool to a restricted Space's allowlist.
          if (direct) await assertMcpConnectionAllowed(tx, actor, row);
          else await allowConnectedTool(tx, actor, mcpServerToolKeys(row));
          return { row, created: !existing };
        }),
    );
    return created
      ? await announceMcpServer(row, actor)
      : mcpServerDto(
          row,
          await ctx.mcpOAuth.summaryFor(row, actor),
          await mcpViewer(deps.prisma, actor, deps.env.webOrigin),
        );
  }

  return {
    // A browser outside the web app cannot share the original tab's local storage.
    sessionSpace: authed.mcp.oauth.sessionSpace.handler(async ({ context, input }) => {
      const { userId } = context.actor;
      const session = await runAsSystem(
        "locate the member's own pending OAuth sign-in across their Spaces",
        () =>
          deps.prisma.mcpOAuthSession.findFirst({
            where: { id: input.sessionId, userId, space: { memberships: { some: { userId } } } },
            select: { spaceId: true },
          }),
      );
      return session?.spaceId ?? null;
    }),
    connectServer,
    addAccount: authed.mcp.servers.addAccount.handler(({ context, input }) =>
      addAccount(context.actor, input),
    ),
  };
}

async function readAccountCard(
  tx: Prisma.TransactionClient,
  actor: Actor,
  card: NonNullable<McpServerAccountInput["card"]>,
) {
  const { threadId, messageId } = card;
  await assertThreadVisible(tx, actor, threadId);
  await tx.$executeRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
  const message = await tx.message.findFirst({
    where: {
      id: messageId,
      threadId,
      role: "bot",
    },
    select: { id: true, blocks: true, botId: true, runId: true },
  });
  if (
    !message?.botId ||
    !message.runId ||
    !(await tx.run.findFirst({
      where: {
        id: message.runId,
        threadId,
        botId: message.botId,
        userId: actor.userId,
        spaceId: actor.spaceId,
      },
      select: { id: true },
    }))
  )
    throw new AppCardChangedError();
  return { ...message, botId: message.botId };
}

export async function checkAppAccount(
  tx: Prisma.TransactionClient,
  actor: Actor,
  card: NonNullable<RpcInput<"mcp/servers/connect">["card"]>,
  serverId: string | undefined,
  endpoint: string | null,
) {
  const message = await readAccountCard(tx, actor, card);
  const block = storedMessageBlocks(message).find(
    (candidate) =>
      candidate.kind === "app_connect" &&
      candidate.connectorId === MCP_PRESET_CONNECTOR_ID &&
      candidate.provider === card.appProvider,
  );
  if (message.botId !== card.botId || block?.kind !== "app_connect" || block.status !== "pending")
    throw new AppCardChangedError();
  const target = block.accountServerId ?? block.accountParentId;
  const preset = mcpPresetForBlock(block);
  if (
    (target && serverId !== target) ||
    !preset?.url ||
    normalizeMcpEndpoint(preset.url) !== normalizeMcpEndpoint(endpoint)
  )
    throw new AppCardChangedError();
}

/** Persist the target before opening a browser. An abandoned or remounted card resumes the same account. */
async function bindAccountToCard(
  tx: Prisma.TransactionClient,
  actor: Actor,
  card: NonNullable<McpServerAccountInput["card"]>,
  parent: { id: string; endpoint: string | null; enabled: boolean },
  serverId: string,
) {
  const { threadId, messageId } = card;
  const message = await readAccountCard(tx, actor, card);
  const parentId = parent.id;
  // Only a deleted account may be replaced. A concurrent second click must roll back.
  const previous = storedMessageBlocks(message).find(
    (block) => block.kind === "app_connect" && block.accountParentId === parentId,
  );
  if (
    previous?.kind !== "app_connect" ||
    !parent.enabled ||
    !parent.endpoint ||
    normalizeMcpEndpoint(mcpPresetForBlock(previous)?.url) !== normalizeMcpEndpoint(parent.endpoint)
  )
    throw new AppCardChangedError();
  if (
    previous.accountServerId &&
    (await tx.mcpServer.findFirst({
      where: { id: previous.accountServerId },
      select: { id: true },
    }))
  )
    throw new AppCardChangedError();
  const next = changeMessageBlocks(message, (block) =>
    block.kind === "app_connect" && block.status === "pending" && block.accountParentId === parentId
      ? { ...block, accountServerId: serverId }
      : block,
  );
  if (!next) throw new AppCardChangedError();
  await tx.message.update({ where: { id: messageId }, data: { blocks: next.stored } });
  return appendEventInTransaction(tx, {
    spaceId: actor.spaceId,
    threadId,
    botId: message.botId,
    type: "thread.message.updated",
    payload: { messageId, role: "bot", blocks: next.blocks },
  });
}

const isRecord = (value: unknown): value is object =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

type McpServerRow = Awaited<ReturnType<Prisma.TransactionClient["mcpServer"]["update"]>>;

/** One account's move to its server's new address, prepared before the transaction. */
type McpAccountMove = {
  id: string;
  revision: number;
  secretId: string | null;
  ciphertext: string | null;
  /** The address it moves to. */
  endpoint: string | null;
  data: Prisma.McpServerUncheckedUpdateInput;
  stored: { id: string; ciphertext: string } | null;
  clearing: boolean;
};

type MovedServer = Pick<McpServerRow, "id" | "transport" | "accountOfId" | "organizationId">;

/**
 * A server's accounts are the owner's across their Spaces, so moving the server moves each of them,
 * including one kept to a Space the caller's tenant context cannot see.
 */
const ACCOUNT_MOVE_REASON = "move every account of an MCP server to its new address";
/** Accounts are only ever personal, so these are the owner's in any of their Spaces. */
const ownAccountsOf = (actor: Actor, parentId: string) => ({
  accountOfId: parentId,
  userId: actor.userId,
  organizationId: null,
});
const ownAccountSecret = (actor: Actor, id: string) => ({
  id,
  userId: actor.userId,
  organizationId: null,
});

const ACCOUNT_ADDRESS_CHANGED = "This server's address changed. Reopen the account and try again.";

/** An account's save keeps the address its server gives it: a form opened before the server moved
 * still sends the old one, which is no attempt to change it. Credentials typed into that form were
 * meant for the old address, so they are refused rather than sent to the new one. */
export function withAccountAddress<Config extends McpServerConfigInput>(
  existing: Pick<McpServerRow, "accountOfId" | "transport" | "endpoint">,
  config: Config,
): Config {
  if (!existing.accountOfId || !existing.endpoint || config.transport === "stdio") return config;
  const transport = existing.transport as "streamable_http" | "sse";
  const moved =
    config.transport !== transport ||
    !URL.canParse(config.endpoint) ||
    new URL(config.endpoint).href !== new URL(existing.endpoint).href;
  const credentials =
    Object.values(config.headers ?? {}).some(Boolean) ||
    ("secret" in config && Boolean(config.secret)) ||
    Boolean(config.oauthClient);
  if (moved && credentials) throw new ClientError("CONFLICT", ACCOUNT_ADDRESS_CHANGED);
  return { ...config, transport, endpoint: existing.endpoint };
}

/**
 * Accounts sign in at their server's address, so only the server changes it, and when it moves
 * they move with it, with what a move does to any server: its sign-in, token and header values
 * stay behind with the old address. A server with accounts stays remote.
 */
export async function prepareMoves(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  actor: Actor,
  existing: MovedServer,
  config: McpServerConfigInput,
  endpointChanged: unknown,
): Promise<McpAccountMove[] | null> {
  if (!endpointChanged && config.transport === existing.transport) return null;
  if (existing.accountOfId)
    throw new ClientError(
      "BAD_REQUEST",
      "This account uses its server's address. Change it on the server.",
    );
  if (existing.organizationId) return null;
  const accounts = await runAsSystem(ACCOUNT_MOVE_REASON, () =>
    deps.prisma.mcpServer.findMany({
      where: ownAccountsOf(actor, existing.id),
      include: { secret: { select: { id: true, ciphertext: true } } },
    }),
  );
  if (accounts.length === 0) return [];
  if (config.transport === "stdio")
    throw new ClientError(
      "BAD_REQUEST",
      "This MCP server has other accounts. Remove them before running it as a command.",
    );
  const next = {
    transport: config.transport,
    endpoint: config.endpoint,
    endpointChanged: Boolean(endpointChanged),
  };
  // Every read before any write, so an account that cannot be read leaves nothing written.
  const read = await Promise.all(
    accounts.map(async (account) => {
      let material: McpSecretMaterial | null = account.secret ? null : {};
      // A failed load fails the save, so a retry can still move what the account keeps.
      const plaintext = account.secret
        ? await deps.secrets.load(account.secret.ciphertext, account.secret.id)
        : null;
      if (plaintext !== null) {
        try {
          const value = JSON.parse(plaintext);
          if (isRecord(value)) material = value;
        } catch {
          // A malformed credential cannot follow the account anywhere; a move drops it.
        }
      }
      const storedHeaders = isRecord(account.headers) ? Object.keys(account.headers) : [];
      const built: McpMaterialUpdate =
        material === null
          ? next.endpointChanged
            ? { action: "store", material: {} }
            : { action: "keep" }
          : buildMcpUpdateMaterial(
              material,
              {
                slug: account.slug,
                name: account.name,
                description: account.description,
                enabled: account.enabled,
                verbatimResults: account.verbatimResults,
                transport: next.transport,
                endpoint: next.endpoint,
                // Sent blank, so the stored values stay only while the address does.
                headers: Object.fromEntries(storedHeaders.map((key) => [key, ""])),
              },
              { clearOAuth: next.endpointChanged, endpointChanged: next.endpointChanged },
            );
      return { account, built, storedHeaders };
    }),
  );
  const writes = await Promise.allSettled(
    read.map(async ({ account, built, storedHeaders }): Promise<McpAccountMove> => {
      const store = built.action === "store";
      const stored =
        store && Object.keys(built.material).length > 0
          ? await deps.secrets.put(
              JSON.stringify(built.material),
              computerContext(actor, "mcp", "mcp.update"),
            )
          : null;
      const headers = store
        ? Object.keys(built.material.headers ?? {})
        : next.endpointChanged
          ? []
          : storedHeaders;
      return {
        id: account.id,
        revision: account.revision,
        secretId: account.secretId,
        ciphertext: account.secret?.ciphertext ?? null,
        endpoint: next.endpoint,
        stored,
        clearing: store && !stored,
        data: {
          transport: next.transport,
          endpoint: next.endpoint,
          headers: Object.fromEntries(headers.map((key) => [key, true])),
          revision: { increment: 1 },
          // The old verdict is about the old address.
          healthStatus: "unknown",
          healthMessage: null,
          healthToolCount: null,
          healthCheckedAt: null,
        },
      };
    }),
  );
  const failed = writes.find((write) => write.status === "rejected");
  if (!failed)
    return writes.flatMap((write) => (write.status === "fulfilled" ? [write.value] : []));
  // The cleanup that follows a refused save drops the copies already written.
  const orphans = writes.flatMap((write) =>
    write.status === "fulfilled" && write.value.stored ? [write.value.stored] : [],
  );
  return persistPreparedSecret(deps.prisma, deps.secrets, orphans, () =>
    Promise.reject(failed.reason),
  );
}

/** Writes what a server save stores before its transaction: its accounts' moved copies, then
 * its own material. A failure drops what was written before it. */
export async function prepareSave(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  actor: Actor,
  save: {
    existing: MovedServer;
    config: McpServerConfigInput;
    endpointChanged: unknown;
    material: McpSecretMaterial | null;
  },
) {
  let moves: McpAccountMove[] | null = null;
  try {
    moves = await prepareMoves(deps, actor, save.existing, save.config, save.endpointChanged);
    const stored = save.material
      ? await deps.secrets.put(
          JSON.stringify(save.material),
          computerContext(actor, "mcp", "mcp.update"),
        )
      : null;
    // A refused or retried save drops what it stored, moved accounts' copies too.
    const written = [stored, ...(moves ?? []).map((move) => move.stored)];
    return { moves, stored, written: written.flatMap((secret) => secret ?? []) };
  } catch (error) {
    const orphans = (moves ?? []).flatMap((move) => (move.stored ? [move.stored] : []));
    return persistPreparedSecret(deps.prisma, deps.secrets, orphans, () => Promise.reject(error));
  }
}

/** A Space allows a server and each of its accounts by id, so all of them move together. */
export function movedToolKeys(
  server: { id: string; installId: string | null },
  moves: McpAccountMove[] | null,
) {
  const accounts = (moves ?? []).map((move) => ({ id: move.id, installId: null }));
  return [server, ...accounts].flatMap(mcpServerToolKeys);
}

/** Locks a server and the accounts moving with it in ascending id order, the order saved-client
 * changes lock linked servers in, so the two can't deadlock. Runs before either is read. */
export async function lockServerAndMoves(
  tx: Prisma.TransactionClient,
  actor: Actor,
  serverId: string,
  moves: McpAccountMove[] | null,
) {
  const ids = [serverId, ...(moves ?? []).map((move) => move.id)].sort();
  for (const id of ids) await lockMcpOAuthMaterial(tx, id);
  if (!moves?.length) return;
  // Assignment saves lock rows by database ID. Take the parent and the planned
  // accounts in that order before rechecking the parent and move plan.
  await runAsSystemInTransaction(
    tx,
    ACCOUNT_MOVE_REASON,
    () =>
      tx.$queryRaw`SELECT id FROM mcp_servers WHERE "userId" = ${actor.userId}
      AND "organizationId" IS NULL AND id = ANY(${ids}::text[])
      AND (id = ${serverId} OR "accountOfId" = ${serverId})
      ORDER BY id FOR UPDATE`,
  );
}

/** Checks each moved account in its own Space, so one kept to a Space the caller is not in
 * gets a verdict about its new address too. The move is already saved, so a check that fails
 * is logged and the rest still run. */
export async function probeMoved(
  db: Parameters<typeof spacePaused>[0],
  moved: McpServerRow[],
  actor: Actor,
  probe: (account: McpServerRow, owner: Actor) => Promise<unknown>,
) {
  for (const account of moved) {
    const owner = account.spaceId ? { ...actor, spaceId: account.spaceId } : actor;
    // Nothing runs in a paused Space, a check asked for from another Space included.
    if (await spacePaused(db, owner.spaceId)) continue;
    await bestEffort(
      "probe a moved MCP server account",
      runAsTenant(owner, () => probe(account, owner)),
    );
  }
}

/** Moves the prepared accounts in the server's own transaction, or returns null without writing
 * when an account changed, was added or was removed since, so the caller prepares the save
 * again. `null` moves means the address stays. */
export async function applyMoves(
  tx: Prisma.TransactionClient,
  actor: Actor,
  parentId: string,
  moves: McpAccountMove[] | null,
): Promise<McpServerRow[] | null> {
  if (!moves) return [];
  return runAsSystemInTransaction(tx, ACCOUNT_MOVE_REASON, () =>
    moveAccounts(tx, actor, parentId, moves),
  );
}

async function moveAccounts(
  tx: Prisma.TransactionClient,
  actor: Actor,
  parentId: string,
  moves: McpAccountMove[],
): Promise<McpServerRow[] | null> {
  const current = await tx.mcpServer.findMany({
    where: ownAccountsOf(actor, parentId),
    include: { secret: { select: { ciphertext: true } } },
  });
  const unchanged =
    current.length === moves.length &&
    current.every((account) => {
      const move = moves.find((candidate) => candidate.id === account.id);
      return (
        move?.revision === account.revision &&
        move.secretId === account.secretId &&
        move.ciphertext === (account.secret?.ciphertext ?? null)
      );
    });
  if (!unchanged) return null;
  const moved: McpServerRow[] = [];
  for (const move of moves) {
    const account = current.find((candidate) => candidate.id === move.id)!;
    if (move.stored)
      await tx.secret.create({
        data: {
          id: move.stored.id,
          ...(await serverSecretOwner(tx, account, {
            userId: actor.userId,
            spaceId: account.spaceId ?? actor.spaceId,
          })),
          kind: "mcp",
          ciphertext: move.stored.ciphertext,
        },
      });
    moved.push(
      await tx.mcpServer.update({
        where: { id: move.id },
        data: {
          ...move.data,
          ...(move.stored ? { secretId: move.stored.id } : move.clearing ? { secretId: null } : {}),
        },
      }),
    );
    if ((move.stored || move.clearing) && move.secretId)
      await tx.secret.deleteMany({ where: ownAccountSecret(actor, move.secretId) });
  }
  return moved;
}
