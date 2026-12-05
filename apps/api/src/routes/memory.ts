import { ORPCError } from "@orpc/server";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import {
  buildAgentMemoryPrompt,
  buildAgentMemoryPromptFromSnapshot,
  isScratchpadStatus,
  latestEndedDate,
  listScratchpadItems,
  mapScratchpadItem,
  memoryProviderDescriptors,
  readAgentMemory,
  resolveMemoryEntryStore,
  userMemoryDate,
} from "@rakazo/adapters";
import type { Actor, SettingsScope } from "@rakazo/contracts";
import { isDeletableMemoryDocument } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { accountPreferencesChangesScope, IsolationError } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import {
  disconnectMemoryProvider,
  persistMemoryProviderConfig,
  readMemoryProviderConfig,
  updateMemoryProviderConfig,
  updateMemoryProviderDefaultScope,
} from "../integrations/memory-provider-config.js";
import type { RouterContext } from "./context.js";

export function memoryRoutes(ctx: RouterContext) {
  const { deps, repos, taughtSkills, agentSkills, authed } = ctx;
  const memoryChanged = (actor: Actor, scope: SettingsScope | undefined) =>
    Promise.all([
      deps.events.publishSpaceChange?.(accountPreferencesChangesScope(actor.userId), "memory"),
      scope === "account" ? undefined : deps.events.publishSpaceChange?.(actor.spaceId, "memory"),
    ]);
  return {
    memory: {
      list: authed.memory.list.handler(async ({ context, input }) => {
        const memoryEntries = resolveMemoryEntryStore(deps);
        if (memoryEntries) {
          if (input.scope !== "user" && input.botId) {
            await bestEffort(
              "sync bot memory entries on list",
              memoryEntries.ensureSynced("bot", input.botId, {
                spaceId: context.actor.spaceId,
              }),
            );
          }
          if (input.scope !== "bot") {
            await bestEffort(
              "sync shared memory entries on list",
              memoryEntries.ensureSynced("user", null, { spaceId: context.actor.spaceId }),
            );
          }
        }
        const docs = await deps.prisma.memoryDocument.findMany({
          where: {
            spaceId: context.actor.spaceId,
            ...(input.botId ? { botId: input.botId } : {}),
            ...(input.scope ? { scope: input.scope } : {}),
          },
        });
        return docs.map((doc) => ({
          id: doc.id,
          scope: doc.scope as "bot" | "user",
          botId: doc.botId,
          path: doc.path,
          content: doc.content,
          revision: doc.revision,
          updatedAt: doc.updatedAt.toISOString(),
        }));
      }),
      budget: authed.memory.budget.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const memoryEntries = resolveMemoryEntryStore(deps);
        if (memoryEntries) {
          const now = new Date();
          const today = await userMemoryDate(deps.prisma, context.actor.userId, now);
          const snapshot = await memoryEntries.loadPromptState({
            spaceId: context.actor.spaceId,
            botId: input.botId,
            today,
            endedBefore: latestEndedDate(now),
            now,
          });
          return buildAgentMemoryPromptFromSnapshot(snapshot).plan;
        }
        // Read through the store a run uses, so the numbers match what the bot receives.
        const documents = await readAgentMemory(
          deps.memory,
          input.botId,
          {
            operationId: "mem",
            traceId: "mem",
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            botId: input.botId,
            signal: context.signal ?? new AbortController().signal,
          },
          latestEndedDate(new Date()),
        );
        return buildAgentMemoryPrompt(documents).plan;
      }),
      update: authed.memory.update.handler(async ({ context, input }) => {
        const doc = await deps.prisma.memoryDocument.findFirst({
          where: {
            id: input.documentId,
            spaceId: context.actor.spaceId,
          },
        });
        if (!doc) throw new IsolationError();
        const updated = await deps.memory
          .commit(
            {
              scope: doc.scope as "bot" | "user",
              botId: doc.botId ?? undefined,
              path: doc.path,
              content: input.content,
              expectedRevision: input.expectedRevision,
            },
            {
              operationId: "mem",
              traceId: "mem",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: new AbortController().signal,
            },
          )
          .catch((error: unknown) => {
            if (error instanceof MemoryRevisionConflictError) {
              throw new ClientError("CONFLICT", error.message);
            }
            throw error;
          });
        let updatedAt = new Date();
        let responseContent = updated.content;
        let responseRevision = updated.revision;
        const memoryEntries = resolveMemoryEntryStore(deps);
        if (memoryEntries) {
          await bestEffort(
            "sync memory document entries",
            (async () => {
              const refreshed = await deps.prisma.memoryDocument.findFirst({
                where: { id: updated.id, spaceId: context.actor.spaceId },
                select: { updatedAt: true },
              });
              updatedAt = refreshed?.updatedAt ?? updatedAt;
              await memoryEntries.syncDocumentToEntries({
                id: updated.id,
                spaceId: doc.spaceId,
                userId: doc.userId,
                botId: doc.botId,
                scope: doc.scope,
                path: updated.path,
                content: updated.content,
                updatedAt,
              });
              const live = await deps.prisma.memoryDocument.findFirst({
                where: { id: updated.id, spaceId: context.actor.spaceId },
                select: { content: true, revision: true, updatedAt: true },
              });
              if (live && live.revision >= updated.revision) {
                responseContent = live.content;
                responseRevision = live.revision;
                updatedAt = live.updatedAt;
              }
            })(),
          );
        }
        return {
          id: updated.id,
          scope: doc.scope as "bot" | "user",
          botId: doc.botId,
          path: updated.path,
          content: responseContent,
          revision: responseRevision,
          updatedAt: updatedAt.toISOString(),
        };
      }),
      remove: authed.memory.remove.handler(async ({ context, input }) => {
        const doc = await deps.prisma.memoryDocument.findFirst({
          where: {
            id: input.documentId,
            spaceId: context.actor.spaceId,
          },
        });
        if (!doc) throw new IsolationError();
        if (!isDeletableMemoryDocument(doc.path)) {
          throw new ORPCError("BAD_REQUEST", {
            message: `${doc.path} cannot be deleted; edit its content instead.`,
          });
        }
        const memoryEntries = resolveMemoryEntryStore(deps);
        if (memoryEntries) {
          await memoryEntries.removeDocumentWithEntries({
            id: doc.id,
            spaceId: context.actor.spaceId,
            scope: doc.scope as "bot" | "user",
            botId: doc.botId,
            documentPath: doc.path,
          });
        } else {
          await deps.memory.remove(
            {
              id: doc.id,
              scope: doc.scope as "bot" | "user",
              botId: doc.botId ?? undefined,
              path: doc.path,
            },
            {
              operationId: "mem",
              traceId: "mem",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: new AbortController().signal,
            },
          );
        }
        return { ok: true as const };
      }),
      exportMarkdown: authed.memory.exportMarkdown.handler(async ({ context, input }) => {
        const docs = await deps.prisma.memoryDocument.findMany({
          where: {
            spaceId: context.actor.spaceId,
            ...(input.botId ? { botId: input.botId } : {}),
          },
        });
        return docs.map((d) => `# ${d.path}\n\n${d.content}`).join("\n\n");
      }),
      providerConfig: authed.memory.providerConfig.handler(({ context, input }) =>
        readMemoryProviderConfig(deps, context.actor, input?.scope),
      ),
      providers: authed.memory.providers.handler(() => memoryProviderDescriptors()),
      connectProvider: authed.memory.connectProvider.handler(async ({ context, input }) => {
        const result = await persistMemoryProviderConfig(deps, context.actor, input);
        await memoryChanged(context.actor, input?.scope);
        return result;
      }),
      updateProvider: authed.memory.updateProvider.handler(async ({ context, input }) => {
        const result = await updateMemoryProviderConfig(deps, context.actor, input);
        await memoryChanged(context.actor, input?.scope);
        return result;
      }),
      setDefaultScope: authed.memory.setDefaultScope.handler(async ({ context, input }) => {
        const result = await updateMemoryProviderDefaultScope(deps, context.actor, input);
        await memoryChanged(context.actor, input?.scope);
        return result;
      }),
      disconnectProvider: authed.memory.disconnectProvider.handler(async ({ context, input }) => {
        const result = await disconnectMemoryProvider(
          deps,
          context.actor,
          input?.scope,
          input?.expectedConnection,
        );
        await memoryChanged(context.actor, input?.scope);
        return result;
      }),
    },
    scratchpad: {
      list: authed.scratchpad.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return listScratchpadItems(
          { prisma: deps.prisma },
          {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            status: input.status,
            includeDone: input.includeDone ?? false,
          },
        );
      }),
      create: authed.scratchpad.create.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const row = await deps.prisma.scratchpadItem.create({
          data: {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            userId: context.actor.userId,
            title: input.title.trim(),
            status: input.status,
            notes: input.notes.trim(),
          },
        });
        return mapScratchpadItem(row);
      }),
      update: authed.scratchpad.update.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
          },
        });
        if (!existing) throw new IsolationError();
        if (input.status !== undefined && !isScratchpadStatus(input.status)) {
          throw new ORPCError("BAD_REQUEST", { message: "Invalid scratchpad status." });
        }
        const row = await deps.prisma.scratchpadItem.update({
          where: { id: existing.id },
          data: {
            ...(input.title !== undefined ? { title: input.title.trim() } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.notes !== undefined ? { notes: input.notes.trim() } : {}),
          },
        });
        return mapScratchpadItem(row);
      }),
      remove: authed.scratchpad.remove.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
          },
        });
        if (!existing) throw new IsolationError();
        await deps.prisma.scratchpadItem.delete({ where: { id: existing.id } });
        return { ok: true as const };
      }),
    },
    skills: {
      list: authed.skills.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return taughtSkills.list(context.actor, input.botId);
      }),
      get: authed.skills.get.handler(async ({ context, input }) =>
        taughtSkills.get(context.actor, input.skillId),
      ),
      start: authed.skills.start.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return taughtSkills.start(context.actor, input.botId, input.goal);
      }),
      appendEvent: authed.skills.appendEvent.handler(async ({ context, input }) =>
        taughtSkills.appendEvent(context.actor, input.skillId, input.event),
      ),
      snapshot: authed.skills.snapshot.handler(async ({ context, input }) =>
        taughtSkills.snapshot(context.actor, input.skillId),
      ),
      stop: authed.skills.stop.handler(async ({ context, input }) =>
        taughtSkills.stop(context.actor, input.skillId),
      ),
      updateDraft: authed.skills.updateDraft.handler(async ({ context, input }) =>
        taughtSkills.updateDraft(context.actor, input.skillId, {
          name: input.name,
          playbook: input.playbook,
        }),
      ),
      save: authed.skills.save.handler(async ({ context, input }) =>
        taughtSkills.save(context.actor, input.skillId, input.name),
      ),
      testRun: authed.skills.testRun.handler(async ({ context, input }) =>
        taughtSkills.testRun(context.actor, input.skillId, input.prompt),
      ),
      remove: authed.skills.remove.handler(async ({ context, input }) =>
        taughtSkills.remove(context.actor, input.skillId),
      ),
    },
    agentSkills: {
      list: authed.agentSkills.list.handler(async ({ context }) => agentSkills.list(context.actor)),
      get: authed.agentSkills.get.handler(async ({ context, input }) =>
        agentSkills.get(context.actor, input),
      ),
      create: authed.agentSkills.create.handler(async ({ context, input }) =>
        agentSkills.create(context.actor, input),
      ),
      update: authed.agentSkills.update.handler(async ({ context, input }) =>
        agentSkills.update(context.actor, input),
      ),
      remove: authed.agentSkills.remove.handler(async ({ context, input }) =>
        agentSkills.remove(context.actor, input.skillId),
      ),
    },
  };
}
