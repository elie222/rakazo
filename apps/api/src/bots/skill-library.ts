import {
  builtinAgentSkillRecords,
  instanceSkills,
  previewSkillSource,
  skillStoreUrl,
} from "@rakazo/adapters";
import {
  ClientError,
  containsRandomToken,
  findSkillByName,
  looksLikeCredential,
} from "@rakazo/core";
import {
  accountPreferencesChangesScope,
  deploymentModelChangesScope,
  isUniqueViolation,
  LeaseHeldError,
  lockOwner,
  runAsSystem,
  withLease,
} from "@rakazo/db";
import { requireAdmin } from "../auth/admins.js";
import type { RouterContext } from "../routes/context.js";
import { resolveSkillContent } from "./agent-skills.js";

export function skillLibraryRoutes({ authed, deps }: RouterContext) {
  const { prisma, events } = deps;
  const skills = authed.agentSkills;
  return {
    preview: skills.preview.handler(async ({ input, context }) => {
      try {
        return await withLease(
          prisma,
          `skill-preview:${context.actor.userId}`,
          { ttlMs: 30000, signal: context.signal },
          (lease) => previewSkillSource(input, lease.signal),
        );
      } catch (error) {
        if (error instanceof LeaseHeldError)
          throw new ClientError(
            "TOO_MANY_REQUESTS",
            "Finish the current preview before starting another.",
          );
        throw error;
      }
    }),
    stores: skills.stores.handler(async ({ context }) => {
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: context.actor.userId },
        select: { skillStores: true },
      });
      return user.skillStores;
    }),
    setStore: skills.setStore.handler(async ({ input, context }) => {
      const userId = context.actor.userId;
      const url = skillStoreUrl(input.url);
      const stores = await prisma.$transaction(async (tx) => {
        await lockOwner(tx, userId, "skill-stores");
        const user = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { skillStores: true },
        });
        const next = new Set(user.skillStores);
        if (input.saved) next.add(url);
        else next.delete(url);
        if (next.size > 20)
          throw new ClientError("BAD_REQUEST", "Remove a saved store before adding another.");
        const updated = await tx.user.update({
          where: { id: userId },
          data: { skillStores: [...next] },
          select: { skillStores: true },
        });
        return updated.skillStores;
      });
      await events.publishSpaceChange?.(accountPreferencesChangesScope(userId), "preferences");
      return stores;
    }),
    shared: skills.shared.handler(async ({ context }) => {
      await requireAdmin(deps, context.actor.userId);
      return instanceSkills(prisma);
    }),
    publish: skills.publish.handler(async ({ context, input }) => {
      await requireAdmin(deps, context.actor.userId);
      const skill = resolveSkillContent(input);
      if (
        [skill.content, skill.name, skill.description].some(
          (text) => looksLikeCredential(text) || containsRandomToken(text),
        )
      )
        throw new ClientError("BAD_REQUEST", "Remove credentials before publishing.");
      if (findSkillByName(builtinAgentSkillRecords(), skill.name))
        throw new ClientError("CONFLICT", "A built-in skill already uses that name.");
      try {
        await runAsSystem("publish an admin-reviewed skill to all users", () =>
          prisma.$transaction(async (tx) => {
            await lockOwner(tx, "instance", "shared-skills");
            const catalog = await tx.instanceSkill.findMany({
              select: { name: true, description: true },
            });
            if (catalog.length >= 100)
              throw new ClientError(
                "BAD_REQUEST",
                "Remove a shared skill before publishing another.",
              );
            const characters = [...catalog, skill].reduce(
              (total, entry) => total + entry.name.length + entry.description.length,
              0,
            );
            if (characters > 8000)
              throw new ClientError(
                "BAD_REQUEST",
                "Shared skill names and descriptions can total at most 8,000 characters. Shorten the catalog before publishing.",
              );
            await tx.instanceSkill.create({
              data: { ...skill, nameKey: skill.name.toLowerCase() },
            });
          }),
        );
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ClientError("CONFLICT", "A shared skill already uses that name.");
        throw error;
      }
      await events.publishSpaceChange?.(deploymentModelChangesScope, "capabilities");
      return { ok: true as const };
    }),
    unpublish: skills.unpublish.handler(async ({ input, context }) => {
      await requireAdmin(deps, context.actor.userId);
      if (!input.skillId.startsWith("instance:"))
        throw new ClientError("BAD_REQUEST", "Choose a shared skill.");
      await runAsSystem("unpublish an instance skill", () =>
        prisma.instanceSkill.deleteMany({ where: { id: input.skillId.slice("instance:".length) } }),
      );
      await events.publishSpaceChange?.(deploymentModelChangesScope, "capabilities");
      return { ok: true as const };
    }),
  };
}
