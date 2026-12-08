import { ClientError } from "@rakazo/core";
import {
  archiveCollection,
  archiveCollectionRecord,
  createCollection,
  getCollection,
  listCollectionRecordActivities,
  listCollectionRecordRelations,
  listCollectionRecords,
  listCollections,
  saveCollectionRecord,
  updateCollection,
} from "@rakazo/db";
import type { RouterContext } from "./context.js";

export function collectionsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;

  async function requireMember(spaceId: string, userId: string) {
    const member = await deps.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId } },
      select: { userId: true },
    });
    if (!member) throw new ClientError("FORBIDDEN", "Not a member of this Space");
  }

  return {
    collections: {
      list: authed.collections.list.handler(async ({ context, input }) => {
        await requireMember(context.actor.spaceId, context.actor.userId);
        return listCollections(deps.prisma, context.actor, input);
      }),
      get: authed.collections.get.handler(async ({ context, input }) => {
        await requireMember(context.actor.spaceId, context.actor.userId);
        return getCollection(deps.prisma, context.actor, input.collectionId);
      }),
      create: authed.collections.create.handler(async ({ context, input }) => {
        await requireMember(context.actor.spaceId, context.actor.userId);
        return createCollection(deps.prisma, context.actor, input, deps.events);
      }),
      update: authed.collections.update.handler(async ({ context, input }) => {
        await requireMember(context.actor.spaceId, context.actor.userId);
        return updateCollection(deps.prisma, context.actor, input, deps.events);
      }),
      archive: authed.collections.archive.handler(async ({ context, input }) => {
        await requireMember(context.actor.spaceId, context.actor.userId);
        return archiveCollection(
          deps.prisma,
          context.actor,
          input.collectionId,
          input.archived ?? true,
          deps.events,
        );
      }),
      records: {
        list: authed.collections.records.list.handler(async ({ context, input }) => {
          await requireMember(context.actor.spaceId, context.actor.userId);
          return listCollectionRecords(deps.prisma, context.actor, input);
        }),
        save: authed.collections.records.save.handler(async ({ context, input }) => {
          await requireMember(context.actor.spaceId, context.actor.userId);
          return saveCollectionRecord(deps.prisma, context.actor, input, deps.events);
        }),
        archive: authed.collections.records.archive.handler(async ({ context, input }) => {
          await requireMember(context.actor.spaceId, context.actor.userId);
          return archiveCollectionRecord(
            deps.prisma,
            context.actor,
            input.collectionId,
            input.recordId,
            input.archived,
            deps.events,
          );
        }),
        relations: authed.collections.records.relations.handler(async ({ context, input }) => {
          await requireMember(context.actor.spaceId, context.actor.userId);
          return listCollectionRecordRelations(
            deps.prisma,
            context.actor,
            input.collectionId,
            input.recordId,
          );
        }),
        activities: authed.collections.records.activities.handler(async ({ context, input }) => {
          await requireMember(context.actor.spaceId, context.actor.userId);
          return listCollectionRecordActivities(
            deps.prisma,
            context.actor,
            input.collectionId,
            input.recordId,
          );
        }),
      },
    },
  };
}
