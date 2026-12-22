import type { Prisma } from "@rakazo/db";
import { skillBatchFitsOnCard } from "../approvals/approval-ask.js";
import { refusal } from "../runs/turn/tool-refusal.js";
import { parseSkillOperation } from "./skill-operation-parse.js";
import type { SkillOwner } from "./skill-tools.js";
import { findOwnedSkillRow, MAX_SKILL_OPERATIONS, skillNameInNfc } from "./skill-tools.js";

/**
 * Binds each operation to the skill it names now, so an approval answered after a rename or a
 * replacement still edits the skill the card described.
 */
async function bindSkillManageOperations(
  prisma: Pick<Prisma.TransactionClient, "agentSkill" | "space">,
  owner: SkillOwner,
  operations: unknown,
  secrets: string[],
): Promise<{ operations: unknown } | { error: string }> {
  if (!Array.isArray(operations)) return { operations };
  // Refuse an oversized batch before a lookup per operation, and before any approval card.
  if (operations.length > MAX_SKILL_OPERATIONS)
    return { error: `Use at most ${MAX_SKILL_OPERATIONS} operations per call.` };
  // The owner must see every target, so a batch too long for one card is split instead.
  if (!skillBatchFitsOnCard(operations, secrets))
    return { error: "These operations name more than one approval can show; split them." };
  const bound: unknown[] = [];
  // A later operation may add files to a skill this batch creates, which has no id yet. Names
  // compare as the save's lookup does, so an equivalent spelling finds the new skill too.
  const created = new Set<string>();
  for (const [index, raw] of operations.entries()) {
    // An operation the save would refuse never reaches an approval card.
    const parsed = parseSkillOperation(raw);
    if ("error" in parsed) return { error: `Operation ${index + 1}: ${parsed.error}` };
    const record = raw as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (record.action === "create") {
      if (name) created.add(skillNameInNfc(name));
      bound.push(raw);
      continue;
    }
    if (!name || created.has(skillNameInNfc(name))) {
      bound.push(raw);
      continue;
    }
    const row = await findOwnedSkillRow(prisma, owner, { name });
    if (!row) return { error: `No skill named "${name}".` };
    if (row.source !== "user" || row.organizationId)
      return { error: "Builtin and plugin skills are read-only." };
    bound.push({ ...record, skillId: row.id });
  }
  return { operations: bound };
}

/**
 * Binds a skill_manage or skill_delete request in place, so an approval answered after a rename
 * still acts on the skill the card described.
 */
export async function bindSkillManageRequest(
  prisma: Pick<Prisma.TransactionClient, "agentSkill" | "space">,
  run: SkillOwner,
  request: {
    name: string;
    nextApprovedTool?: string;
    args: Record<string, unknown>;
    effectRequest?: unknown;
  },
  /** The run's protected values: the card shows each as a marker, which can be longer. */
  secrets: string[] = [],
): Promise<{ error: string } | undefined> {
  if (request.nextApprovedTool === request.name) return undefined;
  if (request.name === "skill_delete") {
    const name = typeof request.args.name === "string" ? request.args.name.trim() : "";
    // A blank id counts as none, as the delete handler reads it, so the name still gets pinned.
    const skillId = request.args.skillId;
    if (!name || (typeof skillId === "string" && skillId.trim())) return undefined;
    const row = await findOwnedSkillRow(prisma, run, { name });
    // A name that names nothing now must not reach approval: a later skill could take it.
    if (!row) return refusal("skill_management_request_invalid", `No skill named "${name}".`);
    request.args = { ...request.args, skillId: row.id };
    // The stored request is what an approved replay runs, so it carries the bound id too.
    request.effectRequest = request.args;
    return undefined;
  }
  if (request.name !== "skill_manage") return undefined;
  const bound = await bindSkillManageOperations(prisma, run, request.args.operations, secrets);
  if ("error" in bound) return refusal("skill_management_request_invalid", bound.error);
  request.args = { ...request.args, operations: bound.operations };
  request.effectRequest = request.args;
  return undefined;
}
