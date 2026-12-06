import type { SpacePolicy } from "@rakazo/contracts";
import { allowedSpaceToolIds, NO_SPACE_POLICY, spaceToolAllowed } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { recordAuditEvent } from "../account/audit-events.js";
import { isOwnerRole } from "../billing/billing.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { requireSpaceOwner } from "./space-members.js";

type SpaceRef = { spaceId: string; userId: string };
type PolicyDb = Pick<PrismaClient, "spacePolicy">;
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

export class ToolNotAllowedError extends ClientError {
  constructor() {
    super("FORBIDDEN", "This Space's owner hasn't allowed this tool");
    this.name = "ToolNotAllowedError";
  }
}

/** The Space's policy; a Space without one has none of its limits. */
export async function readSpacePolicy(db: PolicyDb, spaceId: string): Promise<SpacePolicy> {
  const row = await db.spacePolicy.findUnique({ where: { spaceId } });
  if (!row) return NO_SPACE_POLICY;
  return {
    model:
      row.modelProvider && row.modelId
        ? { provider: row.modelProvider, modelId: row.modelId }
        : null,
    membersCreateBots: row.membersCreateBots,
    allowedTools: row.restrictTools ? row.allowedTools : null,
  };
}

/** The MCP servers runs in the Space may use, for an `AND`; everything when it allows every tool. */
export async function allowedMcpServerWhere(
  db: PolicyDb,
  spaceId: string,
): Promise<Prisma.McpServerWhereInput> {
  const { allowedTools: allowed } = await readSpacePolicy(db, spaceId);
  if (!allowed) return {};
  return {
    OR: [
      { id: { in: allowedSpaceToolIds(allowed, "mcp") } },
      { installId: { in: allowedSpaceToolIds(allowed, "capability") } },
    ],
  };
}

/** The installed capabilities runs in the Space may use, for an `AND`. */
export async function allowedCapabilityInstallWhere(
  db: PolicyDb,
  spaceId: string,
): Promise<Prisma.CapabilityInstallWhereInput> {
  const { allowedTools: allowed } = await readSpacePolicy(db, spaceId);
  return allowed ? { id: { in: allowedSpaceToolIds(allowed, "capability") } } : {};
}

/** Refuses moving a bot off the model its Space runs every bot on; clearing it is fine. */
export async function refuseLockedModelChange(
  db: Pick<PrismaClient, "spacePolicy" | "bot">,
  spaceId: string,
  botId: string,
  data: { modelProvider?: unknown; modelId?: unknown },
): Promise<void> {
  if (!(await readSpacePolicy(db, spaceId)).model) return;
  const bot = await db.bot.findUnique({
    where: { id: botId },
    select: { modelProvider: true, modelId: true },
  });
  const changes = (key: "modelProvider" | "modelId") =>
    data[key] !== undefined && data[key] !== null && data[key] !== bot?.[key];
  if (changes("modelProvider") || changes("modelId")) throw new ModelLockedError();
}

export async function isSpaceOwner(
  db: Pick<PrismaClient, "spaceMember">,
  ref: SpaceRef,
): Promise<boolean> {
  const membership = await db.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: ref.spaceId, userId: ref.userId } },
    select: { role: true },
  });
  return Boolean(membership && isOwnerRole(membership.role));
}

/** Owner only. Saving no limits removes the policy, so the Space is as if it never had one. */
export async function saveSpacePolicy(
  prisma: Pick<PrismaClient, "spacePolicy" | "spaceMember" | "$transaction">,
  ref: SpaceRef,
  policy: SpacePolicy,
): Promise<SpacePolicy> {
  const next: SpacePolicy = {
    ...policy,
    allowedTools: policy.allowedTools && [...new Set(policy.allowedTools)].sort(),
  };
  const previous = await prisma.$transaction(async (tx) => {
    await requireSpaceOwner(tx, ref);
    const before = await readSpacePolicy(tx, ref.spaceId);
    if (samePolicy(next, NO_SPACE_POLICY)) {
      await tx.spacePolicy.deleteMany({ where: { spaceId: ref.spaceId } });
      return before;
    }
    const data = {
      modelProvider: next.model?.provider ?? null,
      modelId: next.model?.modelId ?? null,
      membersCreateBots: next.membersCreateBots,
      restrictTools: next.allowedTools !== null,
      allowedTools: next.allowedTools ?? [],
    };
    await tx.spacePolicy.upsert({
      where: { spaceId: ref.spaceId },
      create: { spaceId: ref.spaceId, ...data },
      update: data,
    });
    return before;
  });
  if (!samePolicy(previous, next)) {
    await recordAuditEvent({
      action: "space.policy.changed",
      actor: { type: "user", id: ref.userId },
      spaceId: ref.spaceId,
      target: { type: "space", id: ref.spaceId },
      metadata: {
        modelProvider: next.model?.provider ?? null,
        modelId: next.model?.modelId ?? null,
        membersCreateBots: next.membersCreateBots,
        toolsRestricted: next.allowedTools !== null,
        allowedToolCount: next.allowedTools?.length ?? null,
      },
    });
  }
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
