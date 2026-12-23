import { parseSkillMd } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { skillBatchFitsOnCard } from "../approvals/approval-ask.js";
import { refusal } from "../runs/turn/tool-refusal.js";
import { replaceInText } from "./skill-file-operations.js";
import type { SkillManageOperation } from "./skill-operation-parse.js";
import { parseSkillOperation } from "./skill-operation-parse.js";
import type { SkillOwner } from "./skill-tools.js";
import {
  findOwnedSkillRow,
  MAX_SKILL_OPERATIONS,
  matchSkill,
  visibleSkillNames,
} from "./skill-tools.js";
import { MAX_SKILL_CONTENT_CHARS } from "./skill-validation.js";

/** The SKILL.md a patch leaves, when it rewrites that document. */
function patchedSkillMd(operation: SkillManageOperation, content: string | undefined) {
  if (operation.action !== "patch" || (operation.file_path ?? "SKILL.md") !== "SKILL.md") return;
  if (operation.content !== undefined) return operation.content;
  if (content === undefined) return;
  return replaceInText(
    content,
    operation.old_string ?? "",
    operation.new_string ?? "",
    operation.replace_all === true,
    { unit: "chars", value: MAX_SKILL_CONTENT_CHARS },
  );
}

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
  // The save runs the batch in order, so a later operation may name a skill this batch creates
  // (no id yet) or renames. Each operation picks its skill as the save will, from the visible
  // skills as the batch has changed them so far.
  const skills: Array<{ id?: string; name: string; content?: string }> = await visibleSkillNames(
    prisma,
    owner,
  );
  for (const [index, raw] of operations.entries()) {
    // An operation the save would refuse never reaches an approval card.
    const parsed = parseSkillOperation(raw);
    if ("error" in parsed) return { error: `Operation ${index + 1}: ${parsed.error}` };
    // Only an id this binding resolved reaches the save, which edits by id over the shown name.
    const { skillId: _supplied, ...record } = raw as Record<string, unknown>;
    const name = parsed.name;
    if (parsed.action === "create") {
      skills.push({ name, content: parsed.content });
      bound.push(record);
      continue;
    }
    const target = matchSkill(skills, { name });
    if (!target) return { error: `No skill named "${name}".` };
    if (target.id && target.content === undefined) {
      const row = await findOwnedSkillRow(prisma, owner, { skillId: target.id });
      // A rename since the list was read must not bind the renamed skill under the old name.
      if (!row || row.name !== target.name) return { error: `No skill named "${name}".` };
      if (row.source !== "user" || row.organizationId)
        return { error: "Builtin and plugin skills are read-only." };
      target.content = row.content;
    }
    bound.push(target.id ? { ...record, skillId: target.id } : record);
    const content = patchedSkillMd(parsed, target.content);
    if (content === undefined) continue;
    const skill = parseSkillMd(content);
    target.content = content;
    if (!("error" in skill)) target.name = skill.name;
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
