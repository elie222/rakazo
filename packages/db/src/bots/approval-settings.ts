import type {
  ApprovalMode,
  ApprovalRuleScope,
  EffectiveApprovalTarget,
  SettingsScope,
} from "@rakazo/contracts";
import { ANY_SITE_RULE_VALUE, APPROVAL_RULES_CHANGED, ScopedBatchAction } from "@rakazo/contracts";
import type { ActionApprovalRule, StandingApproval } from "@rakazo/core";
import {
  approvalRuleTargetKey,
  botRulesDecide,
  ClientError,
  commandAllowsStandingApproval,
  normalizeCommandRuleValue,
  parseStoredApprovalMode,
  standingApprovalRules,
  storedApprovalCall,
  toolAllowsStandingApproval,
} from "@rakazo/core";
import * as z from "zod";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { storedText } from "../database/text-sanitization.js";
import { organizationPolicyForSpace } from "../spaces/organization-policy.js";
import { lockSpaceSettings, settingsTarget } from "../spaces/space-settings.js";

type Scope = { userId: string; spaceId: string };
/** A write runs in a transaction: it locks the member's settings before picking a copy. */
type ConfirmationsTx = ConfirmationsClient & Pick<Prisma.TransactionClient, "$queryRaw">;
type ConfirmationsClient = Pick<
  PrismaClient,
  | "space"
  | "spaceSettingOverride"
  | "actionApprovalRule"
  | "userActionApprovalRule"
  | "botActionApprovalRule"
  | "actionAutoReviewPreference"
  | "userActionAutoReviewPreference"
>;

const BatchActions = z.array(z.union([z.string(), ScopedBatchAction]));

/** A stored effect's batch actions, or undefined when the effect is not a batch. */
export function storedBatchActions(
  value: Prisma.JsonValue | null | undefined,
  id: string,
): z.infer<typeof BatchActions> | undefined {
  if (value == null) return undefined;
  return readJsonColumn(
    BatchActions,
    value,
    { table: "external_effects", column: "batchActions", id },
    "reject",
  );
}

export async function currentBatchStandingApproval(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "mcpServer">,
  tools: z.infer<typeof BatchActions>,
): Promise<z.infer<typeof BatchActions>> {
  const scoped = tools.find((tool) => typeof tool !== "string");
  if (!scoped) return tools;
  const server = await tx.mcpServer.findUnique({
    where: { id: scoped.connectionId },
    select: { organizationId: true },
  });
  if (!server) return [];
  let revision: number | undefined;
  if (server.organizationId) {
    // Keep the shared server revision stable until the answer and rule save commit together.
    const [current] = await tx.$queryRaw<Array<{ revision: number }>>`
      SELECT revision FROM mcp_servers WHERE id = ${scoped.connectionId} FOR SHARE
    `;
    if (!current) return [];
    revision = current.revision;
  }
  return tools.filter(
    (tool) =>
      typeof tool !== "string" &&
      tool.connectionId === scoped.connectionId &&
      tool.connectionRevision === revision,
  );
}

export type ApprovalRuleInput = { effect: string; matchKind: string; matchValue: string };
export type AutoReviewPreference = {
  enabled: boolean;
  skipApprovals: boolean;
  awayMode?: ApprovalMode | null;
};

/**
 * Approval rules and auto review are confirmations: the account's copy, or the Space's
 * override. Every call reads or writes the copy that applies unless it names one.
 */
function confirmationsTarget(prisma: ConfirmationsClient, scope: Scope, requested?: SettingsScope) {
  return settingsTarget(prisma, scope, "confirmations", requested);
}

export class OrganizationApprovalError extends ClientError {
  constructor(setting: "Never ask" | "permanent approvals") {
    super("FORBIDDEN", `Your organization does not allow ${setting}.`);
  }
}

export class ApprovalRulesChangedError extends ClientError {
  constructor() {
    super("CONFLICT", "Approval rules changed. Try again.", APPROVAL_RULES_CHANGED);
  }
}

async function approvalWriteTarget(
  tx: ConfirmationsTx,
  scope: Scope,
  requested?: ApprovalRuleScope,
  expected?: EffectiveApprovalTarget,
): Promise<ApprovalRuleScope> {
  if (expected && requested !== undefined && requested !== expected.scope) {
    throw new ApprovalRulesChangedError();
  }
  // The rule's foreign key takes this lock too. Bot settings lock the bot before their members.
  if (typeof requested === "object")
    await tx.$queryRaw`SELECT id FROM bots WHERE id = ${requested.botId} FOR KEY SHARE`;
  await lockSpaceSettings(tx, scope);
  if (typeof requested === "object") return requested;
  const effective = await confirmationsTarget(tx, scope, expected ? undefined : requested);
  if (expected && (expected.spaceId !== scope.spaceId || expected.scope !== effective)) {
    throw new ApprovalRulesChangedError();
  }
  return effective;
}

/** Rules and mode come from the same effective copy in one database snapshot. */
export function readEffectiveApprovalRules(prisma: PrismaClient, actor: Scope) {
  return prisma.$transaction(
    async (tx) => {
      const scope = await confirmationsTarget(tx, actor);
      const [rules, preference] = await Promise.all([
        listApprovalRules(tx, actor, scope),
        findAutoReviewPreference(tx, actor, scope),
      ]);
      return { target: { scope, spaceId: actor.spaceId }, rules, preference };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function listApprovalRules(
  prisma: ConfirmationsClient,
  scope: Scope,
  requested?: ApprovalRuleScope,
) {
  const orderBy = { createdAt: "asc" } as const;
  const target =
    typeof requested === "object" ? requested : await confirmationsTarget(prisma, scope, requested);
  const rows =
    typeof target === "object"
      ? await prisma.botActionApprovalRule.findMany({ where: botRules(scope, target), orderBy })
      : target === "account"
        ? await prisma.userActionApprovalRule.findMany({ where: { userId: scope.userId }, orderBy })
        : await prisma.actionApprovalRule.findMany({
            where: { spaceId: scope.spaceId, createdByUserId: scope.userId },
            orderBy,
          });
  // Account rules can also apply outside this organization. Keep the stored copy intact.
  if (!rows.some((rule) => rule.effect === "always_allow")) return rows;
  return (await organizationPolicyForSpace(prisma, scope.spaceId)).allowPermanentApprovals
    ? rows
    : rows.filter((rule) => rule.effect !== "always_allow");
}

function botRules(scope: Scope, { botId }: { botId: string }) {
  return { spaceId: scope.spaceId, botId, userId: scope.userId };
}

/** Every rule for a run: the copy that applies in the Space, then the member's rules for the bot. */
export async function listRunApprovalRules(
  prisma: ConfirmationsClient,
  { botId, ...scope }: Scope & { botId: string | undefined },
): Promise<Array<ActionApprovalRule & { id: string }>> {
  const [rules, forBot] = await Promise.all([
    listApprovalRules(prisma, scope),
    botId === undefined ? [] : listApprovalRules(prisma, scope, { botId }),
  ]);
  return [...rules, ...forBot.map((rule) => ({ ...rule, forBot: true }))] as Array<
    ActionApprovalRule & { id: string }
  >;
}

/** Gives a new bot the member's own rules for another, or only those with `effect`. */
export async function copyBotRules(
  tx: Pick<Prisma.TransactionClient, "botActionApprovalRule">,
  scope: Scope,
  from: string,
  to: string,
  effect?: Prisma.StringFilter,
) {
  const rules = await tx.botActionApprovalRule.findMany({
    where: { ...botRules(scope, { botId: from }), effect },
    select: { effect: true, matchKind: true, matchValue: true },
  });
  const owner = botRules(scope, { botId: to });
  await tx.botActionApprovalRule.createMany({ data: rules.map((rule) => ({ ...rule, ...owner })) });
}

/**
 * Serializes writes to one match in one copy until the caller's transaction ends. Take it after
 * `lockSpaceSettings`, as every rule write does, so the two locks are always taken in one order.
 */
export async function lockApprovalRule(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  scope: Scope,
  target: ApprovalRuleScope,
  rule: { matchKind: string; matchValue: string },
) {
  const owner =
    typeof target === "object"
      ? `bot:${target.botId}:${scope.userId}`
      : target === "account"
        ? `account:${scope.userId}`
        : `${scope.spaceId}:${scope.userId}`;
  const value = approvalRuleTargetKey(rule.matchKind, rule.matchValue);
  await tx.$queryRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${`approval-rule:${owner}:${rule.matchKind}:${value}`}, 0))::text AS "lock"
  `);
}

/**
 * Serializes writes and mode checks of the account-wide approval settings, which every Space
 * that follows them reads, until the caller's transaction ends. Take it after `lockSpaceSettings`
 * and before `lockApprovalRule`, so the locks are always taken in one order.
 */
export async function lockAccountApprovals(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  scope: Scope,
) {
  await tx.$queryRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${`approval-account:${scope.userId}`}, 0))::text AS "lock"
  `);
}

/**
 * Saves a rule once and drops any other effect on the same match in the same copy, so a match
 * has one rule. Tool paths on a connection match exactly, other targets ignore case, and the lock
 * keeps concurrent saves of different effects from both landing. Runs in the caller's transaction.
 */
export async function saveApprovalRule(
  tx: ConfirmationsTx,
  scope: Scope,
  input: ApprovalRuleInput,
  requested?: ApprovalRuleScope,
  expected?: EffectiveApprovalTarget,
  keepStricter = false,
) {
  // The row stores the match value repaired, so the lock, the comparison and the save go by that.
  const cleanedMatchValue = storedText(input.matchValue, "matchValue");
  const normalizedCommand =
    input.matchKind === "command" ? normalizeCommandRuleValue(cleanedMatchValue) : undefined;
  if (input.matchKind === "command" && !normalizedCommand) {
    throw new ClientError("BAD_REQUEST", "Invalid shell command rule.");
  }
  const rule = {
    ...input,
    matchValue: normalizedCommand ?? cleanedMatchValue,
  };
  if (
    rule.effect === "always_allow" &&
    rule.matchKind === "tool" &&
    !toolAllowsStandingApproval(rule.matchValue)
  ) {
    throw new ClientError(
      "BAD_REQUEST",
      "This tool requires approval each time and cannot be always allowed.",
    );
  }
  if (
    rule.effect === "always_allow" &&
    rule.matchKind === "command" &&
    !commandAllowsStandingApproval(rule.matchValue)
  ) {
    throw new ClientError(
      "BAD_REQUEST",
      "This command requires approval each time and cannot be always allowed.",
    );
  }
  if (
    rule.effect === "always_allow" &&
    !(await organizationPolicyForSpace(tx, scope.spaceId)).allowPermanentApprovals
  )
    throw new OrganizationApprovalError("permanent approvals");
  const target = await approvalWriteTarget(tx, scope, requested, expected);
  const value = approvalRuleTargetKey(rule.matchKind, rule.matchValue);
  await lockApprovalRule(tx, scope, target, rule);
  // One rule per match, whatever its effect or spelling. Compared here, not with Prisma's
  // insensitive mode: that is ILIKE, where "_" is a wildcard.
  const replaced = (rows: Array<{ id: string; effect: string; matchValue: string }>) => {
    const matching = rows.filter(
      (row) => approvalRuleTargetKey(rule.matchKind, row.matchValue) === value,
    );
    if (keepStricter && matching.some((row) => row.effect !== "always_allow"))
      throw new ClientError(
        "CONFLICT",
        "Your approval settings ask about every site. Change that rule in settings to allow every site.",
      );
    return matching
      .filter((row) => row.effect !== rule.effect || row.matchValue !== rule.matchValue)
      .map((row) => row.id);
  };
  const select = { id: true, effect: true, matchValue: true } as const;
  if (typeof target === "object") {
    const where = { ...botRules(scope, target), matchKind: rule.matchKind };
    const ids = replaced(await tx.botActionApprovalRule.findMany({ where, select }));
    await tx.botActionApprovalRule.deleteMany({ where: { id: { in: ids } } });
    const match = { botId: target.botId, userId: scope.userId, ...rule };
    return tx.botActionApprovalRule.upsert({
      where: { botId_userId_effect_matchKind_matchValue: match },
      create: { spaceId: scope.spaceId, ...match },
      update: {},
    });
  }
  if (target === "account") {
    const where = { userId: scope.userId, matchKind: rule.matchKind };
    const ids = replaced(await tx.userActionApprovalRule.findMany({ where, select }));
    await tx.userActionApprovalRule.deleteMany({ where: { id: { in: ids } } });
    const row = { userId: scope.userId, ...rule };
    return tx.userActionApprovalRule.upsert({
      where: { userId_effect_matchKind_matchValue: row },
      create: row,
      update: {},
    });
  }
  const where = {
    spaceId: scope.spaceId,
    createdByUserId: scope.userId,
    matchKind: rule.matchKind,
  };
  const ids = replaced(await tx.actionApprovalRule.findMany({ where, select }));
  await tx.actionApprovalRule.deleteMany({ where: { id: { in: ids } } });
  const row = { spaceId: scope.spaceId, createdByUserId: scope.userId, ...rule };
  return tx.actionApprovalRule.upsert({
    where: { spaceId_createdByUserId_effect_matchKind_matchValue: row },
    create: row,
    update: {},
  });
}

/**
 * Saves the Always allow an approval card's answer grants. Allowing every site covers only
 * fetches, so it leaves a rule that blocks or asks about every site in place.
 */
export async function saveStandingApproval(
  tx: ConfirmationsTx,
  scope: Scope,
  target: Pick<ApprovalRuleInput, "matchKind" | "matchValue">,
) {
  const anySite = target.matchKind === "site" && target.matchValue === ANY_SITE_RULE_VALUE;
  await saveApprovalRule(
    tx,
    scope,
    { effect: "always_allow", ...target },
    undefined,
    undefined,
    anySite,
  );
}

export async function removeApprovalRule(
  prisma: ConfirmationsTx,
  scope: Scope,
  id: string,
  requested?: ApprovalRuleScope,
  expected?: EffectiveApprovalTarget,
) {
  const target = await approvalWriteTarget(prisma, scope, requested, expected);
  const { count } =
    typeof target === "object"
      ? await prisma.botActionApprovalRule.deleteMany({ where: { id, ...botRules(scope, target) } })
      : target === "account"
        ? await prisma.userActionApprovalRule.deleteMany({ where: { id, userId: scope.userId } })
        : await prisma.actionApprovalRule.deleteMany({
            where: { id, spaceId: scope.spaceId, createdByUserId: scope.userId },
          });
  if (expected && count === 0) throw new ApprovalRulesChangedError();
}

export async function findAutoReviewPreference(
  prisma: ConfirmationsClient,
  scope: Scope,
  requested?: SettingsScope,
): Promise<AutoReviewPreference | null> {
  const select = { enabled: true, skipApprovals: true, awayMode: true } as const;
  const target = await confirmationsTarget(prisma, scope, requested);
  const stored =
    target === "account"
      ? await prisma.userActionAutoReviewPreference.findUnique({
          where: { userId: scope.userId },
          select,
        })
      : await prisma.actionAutoReviewPreference.findUnique({
          where: { spaceId_userId: { spaceId: scope.spaceId, userId: scope.userId } },
          select,
        });
  if (!stored) return null;
  const awayMode = parseStoredApprovalMode(stored.awayMode);
  if (
    (stored.skipApprovals || awayMode === "never") &&
    !(await organizationPolicyForSpace(prisma, scope.spaceId)).allowNeverAsk
  ) {
    return {
      enabled: stored.skipApprovals ? false : stored.enabled,
      skipApprovals: false,
      awayMode: awayMode === "never" ? "ask" : awayMode,
    };
  }
  return { enabled: stored.enabled, skipApprovals: stored.skipApprovals, awayMode };
}

/** Updates the given fields; a first save fills the rest from `defaults`. */
export async function saveAutoReviewPreference(
  prisma: ConfirmationsTx,
  scope: Scope,
  update: Partial<AutoReviewPreference>,
  defaults: AutoReviewPreference,
  requested?: SettingsScope,
  expected?: EffectiveApprovalTarget,
) {
  if (
    (update.skipApprovals || update.awayMode === "never") &&
    !(await organizationPolicyForSpace(prisma, scope.spaceId)).allowNeverAsk
  )
    throw new OrganizationApprovalError("Never ask");
  const create = {
    enabled: update.enabled ?? defaults.enabled,
    skipApprovals: update.skipApprovals ?? defaults.skipApprovals,
    ...(update.awayMode !== undefined
      ? { awayMode: update.awayMode }
      : defaults.awayMode !== undefined
        ? { awayMode: defaults.awayMode }
        : {}),
  };
  if ((await approvalWriteTarget(prisma, scope, requested, expected)) === "account") {
    await lockAccountApprovals(prisma, scope);
    await prisma.userActionAutoReviewPreference.upsert({
      where: { userId: scope.userId },
      create: { userId: scope.userId, ...create },
      update,
    });
  } else {
    await prisma.actionAutoReviewPreference.upsert({
      where: { spaceId_userId: { spaceId: scope.spaceId, userId: scope.userId } },
      create: { spaceId: scope.spaceId, userId: scope.userId, ...create },
      update,
    });
  }
}

/** Whether the bot's own rules would still decide the call this Always allow answers. */
export async function botRulesOutrank(
  tx: ConfirmationsTx,
  { botId, ...scope }: Scope & { botId: string },
  effect: { kind: string; request: unknown },
  approval: StandingApproval,
) {
  // Held until the answer commits, so a bot rule cannot be saved between this read and the write.
  await lockSpaceSettings(tx, scope);
  const rules = (await listApprovalRules(tx, scope, { botId })) as ActionApprovalRule[];
  return botRulesDecide(
    rules,
    standingApprovalRules(approval),
    storedApprovalCall(effect, approval),
  );
}

/** Saved where the member's confirmations apply in this Space: the account or its override. */
export async function saveStandingApprovals(
  tx: ConfirmationsTx,
  scope: Scope,
  approval: StandingApproval,
) {
  for (const rule of standingApprovalRules(approval)) await saveStandingApproval(tx, scope, rule);
}
