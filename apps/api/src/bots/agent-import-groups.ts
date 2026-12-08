import { ORPCError } from "@orpc/server";
import type { Actor, AgentImportGroupsInput, Group } from "@rakazo/contracts";
import { GROUP_MEMBER_MAX, GROUP_MEMBER_MIN } from "@rakazo/contracts";
import { ClientError, isRecord } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import type { AgentImportServices } from "./agent-import.js";

/**
 * Restores explicit groups from an export in input order. Each group must have at least 2 and at
 * most 10 distinct bots in the actor's space; one refused group does not stop the others.
 */
export async function createImportedGroups(
  services: Pick<AgentImportServices, "createGroup" | "listGroups">,
  actor: Actor,
  input: AgentImportGroupsInput,
  signal?: AbortSignal,
): Promise<({ group: Group } | { error: string; data?: Record<string, unknown> })[]> {
  if (!services.createGroup) {
    throw new ORPCError("NOT_IMPLEMENTED", { message: "Group import is not available." });
  }
  const existing = services.listGroups ? await services.listGroups(actor) : [];
  const sameMembers = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((id) => right.includes(id));
  const results: ({ group: Group } | { error: string; data?: Record<string, unknown> })[] = [];
  for (const item of input.groups) {
    signal?.throwIfAborted();
    const botIds = [...new Set(item.botIds)];
    if (botIds.length < GROUP_MEMBER_MIN) {
      results.push({
        error: "A group needs at least 2 imported bots.",
        data: { reason: "group_too_few_members" },
      });
      continue;
    }
    if (botIds.length > GROUP_MEMBER_MAX) {
      results.push({
        error: `A group can have at most ${GROUP_MEMBER_MAX} bots.`,
        data: { reason: "group_too_many_members" },
      });
      continue;
    }
    const already = existing.find(
      (group) =>
        group.name.trim().toLowerCase() === item.name.trim().toLowerCase() &&
        sameMembers(
          group.members.map((member) => member.botId),
          botIds,
        ),
    );
    if (already) {
      results.push({ group: already });
      continue;
    }
    try {
      const group = await services.createGroup(actor, { name: item.name, botIds });
      existing.push(group);
      results.push({ group });
    } catch (error) {
      const refusal =
        error instanceof ClientError ||
        error instanceof IsolationError ||
        (error instanceof ORPCError && error.status < 500);
      if (!refusal) throw error;
      const data = error instanceof ORPCError && isRecord(error.data) ? error.data : undefined;
      results.push({ error: error.message, ...(data ? { data } : {}) });
    }
  }
  return results;
}
