import { createHash } from "node:crypto";
import type { SpacePolicy } from "@rakazo/contracts";
import {
  allowedSpaceToolIds,
  canonicalSpaceToolKey,
  NO_SPACE_POLICY,
  SPACE_ALLOWED_TOOLS_MAX,
  spaceToolAllowed,
  spaceToolKey,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { AuditEventTx } from "../account/audit-events.js";
import { recordAuditEventInTransaction } from "../account/audit-events.js";
import { isOwnerRole } from "../billing/billing.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { cachedRead } from "../database/read-cache.js";
import { runAsSystemInTransaction } from "../database/row-security.js";
import { mcpServerIn } from "./organization-items.js";
import { organizationPolicyForSpace } from "./organization-policy.js";
import { isSpaceOwner, requireSpaceOwner } from "./space-members.js";

type SpaceRef = { spaceId: string; userId: string };
type PolicyDb = Pick<PrismaClient, "spacePolicy">;
type LockDb = Pick<PrismaClient, "$queryRaw">;
type MemberDb = Pick<PrismaClient, "spacePolicy" | "spaceMember">;

export class BotCreationLockedError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only this Space's owner can create bots here");
    this.name = "BotCreationLockedError";
  }
}

export class ModelLockedError extends ClientError {
  constructor() {
    super("FORBIDDEN", "This Space's owner chose the model for every bot");
    this.name = "ModelLockedError";
  }
}

/** Every refusal to connect a tool, so callers that undo a sign-in handle each the same way. */
export class ToolNotAllowedError extends ClientError {
  constructor(message = "This Space's owner hasn't allowed this tool") {
    super("FORBIDDEN", message);
    this.name = "ToolNotAllowedError";
  }
}

/** The Space's policy; a Space without one has none of its limits. */
export async function readSpacePolicy(db: PolicyDb, spaceId: string): Promise<SpacePolicy> {
  return cachedRead(db, `spacePolicy:${spaceId}`, async () => {
    const row = await db.spacePolicy.findUnique({ where: { spaceId } });
    if (!row) return NO_SPACE_POLICY;
    return {
      model:
        row.modelProvider && row.modelId
          ? { provider: row.modelProvider, modelId: row.modelId }
          : null,
      membersCreateBots: row.membersCreateBots,
      membersControlTeamComputer: row.membersControlTeamComputer,
      allowedTools: row.restrictTools ? row.allowedTools : null,
    };
  });
}

/**
 * Holds the Space's policy for the rest of the transaction: a write it limits shares the lock,
 * so it checks and commits either wholly before a policy save or wholly after it.
 */
export async function lockSpacePolicy(tx: LockDb, spaceId: string, change = false) {
  const key = `space-policy:${spaceId}`;
  await (change
    ? tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text AS "lock"`
    : tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))::text AS "lock"`);
}

/** The MCP servers runs in the Space may use, for an `AND`; everything when it allows every tool. */
async function allowedMcpServerWhere(
  db: PolicyDb,
  spaceId: string,
  policy?: SpacePolicy,
): Promise<Prisma.McpServerWhereInput> {
  const { allowedTools: allowed } = policy ?? (await readSpacePolicy(db, spaceId));
  if (!allowed) return {};
  return {
    OR: [
      { id: { in: allowedSpaceToolIds(allowed, "mcp") } },
      { installId: { in: allowedSpaceToolIds(allowed, "capability") } },
    ],
  };
}

/** For cleanup and detecting temporary policy blocks only. New work requires usableMcpServerIn. */
export async function enabledMcpServerIn(db: PolicyDb, scope: SpaceRef, policy?: SpacePolicy) {
  return {
    enabled: true,
    ...mcpServerIn(scope),
    AND: [await allowedMcpServerWhere(db, scope.spaceId, policy)],
  };
}

export function organizationMcpServerWhere(spaceId: string): Prisma.McpServerWhereInput {
  const personal = (plugin: boolean) => ({
    user: {
      members: {
        some: {
          organization: {
            spaces: { some: { id: spaceId } },
            allowPersonalMcp: true,
            ...(plugin ? { allowPersonalPlugins: true } : {}),
          },
        },
      },
    },
  });
  return {
    OR: [
      { organizationId: { not: null } },
      { installId: null, ...personal(false) },
      personal(true),
    ],
  };
}

/** The MCP servers a member's agents can use in this Space, as its policy allows. */
export async function usableMcpServerIn(
  db: PolicyDb,
  scope: SpaceRef,
  policy?: SpacePolicy,
): Promise<Prisma.McpServerWhereInput> {
  const enabled = await enabledMcpServerIn(db, scope, policy);
  return { ...enabled, AND: [...enabled.AND, organizationMcpServerWhere(scope.spaceId)] };
}

type BotMcpDb = Pick<PrismaClient, "spacePolicy" | "botMcpServer" | "mcpServer">;

/**
 * Loads usable MCP servers assigned to a bot or shared with all bots in one cached read-scope
 * lookup, so connector discovery, cloud-agent listing, and verbatim-result checks share one
 * query pair instead of repeating the same `usableMcpServerIn` scan three times per run.
 */
export async function loadUsableBotMcpServers(
  db: BotMcpDb,
  scope: SpaceRef & { botId: string },
  policy?: SpacePolicy,
) {
  return cachedRead(
    db,
    `usableBotMcpServers:${scope.spaceId}:${scope.userId}:${scope.botId}`,
    async () => {
      const usable = await usableMcpServerIn(db, scope, policy);
      const [assignedRows, shared] = await Promise.all([
        db.botMcpServer.findMany({
          where: {
            botId: scope.botId,
            spaceId: scope.spaceId,
            userId: scope.userId,
            // A server no longer available in this space stays assigned but unused until it is again.
            server: usable,
          },
        }),
        db.mcpServer.findMany({
          where: {
            ...usable,
            allBots: true,
            assignments: {
              none: { botId: scope.botId, spaceId: scope.spaceId, userId: scope.userId },
            },
          },
        }),
      ]);
      type AssignedWithServer = (typeof assignedRows)[number] & {
        server: (typeof shared)[number];
      };
      const missingServerIds = [
        ...new Set(
          assignedRows.filter((row) => !("server" in row && row.server)).map((row) => row.serverId),
        ),
      ];
      const serversById =
        missingServerIds.length > 0
          ? new Map(
              (
                await db.mcpServer.findMany({
                  where: { id: { in: missingServerIds } },
                })
              ).map((server) => [server.id, server]),
            )
          : undefined;
      const assigned: AssignedWithServer[] = [];
      for (const row of assignedRows) {
        const server =
          ("server" in row && (row as { server?: (typeof shared)[number] }).server) ||
          serversById?.get(row.serverId);
        if (server) assigned.push({ ...row, server });
      }
      const servers = [...assigned.map((item) => item.server), ...shared];
      return { assigned, shared, servers };
    },
  );
}

/** The app connections the Space's policy lets its runs use. */
export async function allowedConnections<Row extends { provider: string }>(
  db: PolicyDb,
  spaceId: string,
  rows: Row[],
): Promise<Row[]> {
  const { allowedTools } = await readSpacePolicy(db, spaceId);
  return rows.filter((row) => spaceToolAllowed(allowedTools, [spaceToolKey("app", row.provider)]));
}

/** The installed capabilities runs in the Space may use, for an `AND`. */
export async function allowedCapabilityInstallWhere(
  db: PolicyDb & Pick<PrismaClient, "space">,
  spaceId: string,
): Promise<Prisma.CapabilityInstallWhereInput> {
  const [{ allowedTools: allowed }, policy] = await Promise.all([
    readSpacePolicy(db, spaceId),
    organizationPolicyForSpace(db, spaceId),
  ]);
  const blocked = [
    ...(policy.allowPersonalMcp ? [] : ["mcp"]),
    ...(policy.allowCustomApis ? [] : ["api", "graphql"]),
  ];
  return {
    ...(allowed ? { id: { in: allowedSpaceToolIds(allowed, "capability") } } : {}),
    ...(blocked.length
      ? { OR: [{ organizationId: { not: null } }, { kind: { notIn: blocked } }] }
      : {}),
  };
}

/**
 * Refuses moving a bot off the model its Space runs every bot on; clearing it is fine. Run it in
 * the transaction that writes the bot, which it holds against a policy save.
 */
export async function refuseLockedModelChange(
  tx: Pick<PrismaClient, "spacePolicy" | "bot" | "$queryRaw">,
  spaceId: string,
  botId: string,
  data: { modelProvider?: unknown; modelId?: unknown },
): Promise<void> {
  await lockSpacePolicy(tx, spaceId);
  if (!(await readSpacePolicy(tx, spaceId)).model) return;
  const bot = await tx.bot.findUnique({
    where: { id: botId },
    select: { modelProvider: true, modelId: true },
  });
  const changes = (key: "modelProvider" | "modelId") =>
    data[key] !== undefined && data[key] !== null && data[key] !== bot?.[key];
  if (changes("modelProvider") || changes("modelId")) throw new ModelLockedError();
}

/** Whether this person may create bots in the Space: its owner always, a member unless barred. */
export async function mayCreateBots(
  db: MemberDb,
  ref: SpaceRef,
  policy?: SpacePolicy,
): Promise<boolean> {
  const { membersCreateBots } = policy ?? (await readSpacePolicy(db, ref.spaceId));
  return membersCreateBots || isSpaceOwner(db, ref);
}

/** Whether a Space member may take control of the Space's Team Computer screen. */
export async function mayControlTeamComputer(
  db: MemberDb,
  ref: SpaceRef,
  policy?: SpacePolicy,
): Promise<boolean> {
  const { membersControlTeamComputer } = policy ?? (await readSpacePolicy(db, ref.spaceId));
  return membersControlTeamComputer || isSpaceOwner(db, ref);
}

/** Owner only. Saving no limits removes the policy, so the Space is as if it never had one. */
export async function saveSpacePolicy(
  prisma: Pick<PrismaClient, "spacePolicy" | "spaceMember" | "$transaction">,
  ref: SpaceRef,
  policy: SpacePolicy,
): Promise<SpacePolicy> {
  const next: SpacePolicy = {
    ...policy,
    allowedTools:
      policy.allowedTools && [...new Set(policy.allowedTools.map(canonicalSpaceToolKey))].sort(),
  };
  await prisma.$transaction(async (tx) => {
    await requireSpaceOwner(tx, ref);
    await lockSpacePolicy(tx, ref.spaceId, true);
    const before = await readSpacePolicy(tx, ref.spaceId);
    // A server being moved holds these, so it is moved wholly before this allows it or after.
    await lockAllowedTools(
      tx,
      (next.allowedTools ?? []).filter(
        (key) => !key.startsWith("app:") && !before.allowedTools?.includes(key),
      ),
    );
    if (samePolicy(before, next)) return;
    if (samePolicy(next, NO_SPACE_POLICY)) {
      await tx.spacePolicy.deleteMany({ where: { spaceId: ref.spaceId } });
    } else {
      const data = {
        modelProvider: next.model?.provider ?? null,
        modelId: next.model?.modelId ?? null,
        membersCreateBots: next.membersCreateBots,
        membersControlTeamComputer: next.membersControlTeamComputer,
        restrictTools: next.allowedTools !== null,
        allowedTools: next.allowedTools ?? [],
      };
      await tx.spacePolicy.upsert({
        where: { spaceId: ref.spaceId },
        create: { spaceId: ref.spaceId, ...data },
        update: data,
      });
    }
    await recordAuditEventInTransaction(tx, {
      action: "space.policy.changed",
      actor: { type: "user", id: ref.userId },
      spaceId: ref.spaceId,
      target: { type: "space", id: ref.spaceId },
      metadata: {
        modelProvider: next.model?.provider ?? null,
        modelId: next.model?.modelId ?? null,
        membersCreateBots: next.membersCreateBots,
        membersControlTeamComputer: next.membersControlTeamComputer,
        toolsRestricted: next.allowedTools !== null,
        allowedToolCount: next.allowedTools?.length ?? null,
      },
    });
  });
  return next;
}

function samePolicy(a: SpacePolicy, b: SpacePolicy): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Refuses a member who isn't an owner connecting a tool the Space doesn't allow. A new MCP
 * server or capability has no id to allow yet, so it passes no keys and is refused whenever
 * the Space limits tools.
 */
export async function assertToolAllowed(
  db: MemberDb,
  ref: SpaceRef,
  keys: string[] = [],
): Promise<void> {
  const { allowedTools } = await readSpacePolicy(db, ref.spaceId);
  if (spaceToolAllowed(allowedTools, keys)) return;
  if (!(await isSpaceOwner(db, ref))) throw new ToolNotAllowedError();
}

/** The keys that allow an MCP server: its own, or the capability that installed it. */
export function mcpServerToolKeys(server: { id: string; installId: string | null }): string[] {
  return [
    spaceToolKey("mcp", server.id),
    ...(server.installId ? [spaceToolKey("capability", server.installId)] : []),
  ];
}

export async function assertPersonalToolAllowed(
  db: Pick<PrismaClient, "space">,
  spaceId: string,
  kind: "mcp" | "plugin" | "pluginSkills" | "api" | "graphql",
) {
  const policy = await organizationPolicyForSpace(db, spaceId);
  if ((kind === "mcp" || kind === "plugin") && !policy.allowPersonalMcp)
    throw new ToolNotAllowedError("Your organization only allows shared MCP servers.");
  if ((kind === "plugin" || kind === "pluginSkills") && !policy.allowPersonalPlugins)
    throw new ToolNotAllowedError("Your organization only allows shared plugins.");
  if ((kind === "api" || kind === "graphql") && !policy.allowCustomApis)
    throw new ToolNotAllowedError("Your organization does not allow custom API connections.");
}

export async function assertMcpOrganizationPolicy(
  db: Pick<PrismaClient, "space">,
  ref: SpaceRef,
  server: { installId: string | null; organizationId: string | null },
) {
  if (!server.organizationId)
    await assertPersonalToolAllowed(db, ref.spaceId, server.installId ? "plugin" : "mcp");
}

export async function assertMcpConnectionAllowed(
  db: MemberDb & Pick<PrismaClient, "space">,
  ref: SpaceRef,
  server: { id: string; installId: string | null; organizationId: string | null },
) {
  await assertMcpOrganizationPolicy(db, ref, server);
  await assertToolAllowed(db, ref, mcpServerToolKeys(server));
}

/** Signing a server in connects it, so a limited Space's member signs in only allowed ones. */
export async function assertMcpServerAllowed(
  db: MemberDb & Pick<PrismaClient, "mcpServer" | "space">,
  ref: SpaceRef,
  serverId: string,
): Promise<void> {
  const server = await db.mcpServer.findUnique({
    where: { id: serverId },
    select: { id: true, installId: true, organizationId: true },
  });
  if (server) await assertMcpConnectionAllowed(db, ref, server);
}

/**
 * A sign-in to an existing server allows it as connecting one does: an owner's adds it. Run it in
 * the transaction that stores the sign-in.
 */
export async function allowSignedInMcpServer(
  tx: MemberDb & AuditEventTx & Pick<PrismaClient, "$executeRaw" | "mcpServer">,
  ref: SpaceRef,
  serverId: string,
): Promise<void> {
  const server = await tx.mcpServer.findUnique({
    where: { id: serverId },
    select: { id: true, installId: true, organizationId: true },
  });
  if (!server) return;
  await assertMcpOrganizationPolicy(tx, ref, server);
  await allowConnectedTool(tx, ref, mcpServerToolKeys(server));
}

/**
 * Allows a tool a Space owner connects while the Space limits tools, so their own bots get it,
 * and refuses anyone else. Run it in the transaction that records the connection, which it holds
 * against a policy save. Any of `keys` allows it; an owner's connection adds the first.
 */
export async function allowConnectedTool(
  tx: MemberDb & AuditEventTx & Pick<PrismaClient, "$executeRaw">,
  ref: SpaceRef,
  keys: string[],
): Promise<void> {
  await lockSpacePolicy(tx, ref.spaceId);
  const { allowedTools } = await readSpacePolicy(tx, ref.spaceId);
  if (spaceToolAllowed(allowedTools, keys)) return;
  if (!(await isSpaceOwner(tx, ref))) throw new ToolNotAllowedError();
  const canonical = canonicalSpaceToolKey(keys[0]!);
  // Owners connecting at once share the lock, so each adds its key in one statement.
  const added = await tx.$executeRaw`
    UPDATE "space_policies"
    SET "allowedTools" = array_append("allowedTools", ${canonical}), "updatedAt" = now()
    WHERE "spaceId" = ${ref.spaceId} AND NOT (${canonical} = ANY("allowedTools"))
      AND cardinality("allowedTools") < ${SPACE_ALLOWED_TOOLS_MAX}`;
  if (added > 0)
    await recordAuditEventInTransaction(tx, {
      action: "space.policy.changed",
      actor: { type: "user", id: ref.userId },
      spaceId: ref.spaceId,
      target: { type: "space", id: ref.spaceId },
      metadata: { allowedToolAdded: canonical },
    });
  else if (!(await readSpacePolicy(tx, ref.spaceId)).allowedTools?.includes(canonical))
    throw new ToolNotAllowedError("This Space has reached its tool limit");
}

/** Tools share this many locks, so a save allowing thousands still takes few. */
const TOOL_LOCK_SLOTS = 64;

/**
 * Holds tools that a Space allows by id against a policy save that starts allowing them, for the
 * rest of the transaction. Slots are taken in order, so two holders never wait on each other.
 */
async function lockAllowedTools(tx: LockDb, keys: string[]) {
  const slots = new Set(
    keys.map((key) => createHash("sha256").update(key).digest().readUInt32BE(0) % TOOL_LOCK_SLOTS),
  );
  for (const slot of [...slots].sort((a, b) => a - b)) {
    const lock = `space-policy-tool:${slot}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))::text AS "lock"`;
  }
}

/**
 * Refuses changing what an allowed tool runs, such as moving its MCP server or adding servers to
 * its plugin, unless the actor owns every Space that allows it by one of `keys`: each would keep
 * running the change under that allowance. Run it in the transaction that makes the change,
 * which it holds against a save that allows the tool.
 */
export async function assertOwnsSpacesAllowing(
  tx: Pick<PrismaClient, "spacePolicy" | "spaceMember"> & LockDb,
  userId: string,
  keys: string[],
): Promise<void> {
  await lockAllowedTools(tx, keys);
  await runAsSystemInTransaction(tx, "Spaces that allow a tool being changed", async () => {
    const allowing = await tx.spacePolicy.findMany({
      where: { restrictTools: true, allowedTools: { hasSome: keys } },
      select: { spaceId: true },
    });
    if (allowing.length === 0) return;
    const memberships = await tx.spaceMember.findMany({
      where: { userId, spaceId: { in: allowing.map((row) => row.spaceId) } },
      select: { spaceId: true, role: true },
    });
    const owned = new Set(
      memberships.filter((row) => isOwnerRole(row.role)).map((row) => row.spaceId),
    );
    if (allowing.some((row) => !owned.has(row.spaceId))) throw new ToolNotAllowedError();
  });
}
