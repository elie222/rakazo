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
import { requireSpaceMembership } from "../content/space-membership.js";
import type { RouterContext } from "./context.js";

export function collectionsRoutes(ctx: RouterContext) {
  const { deps, collectionsEnabled } = ctx;

  return {
    collections: {
      list: collectionsEnabled.collections.list.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return listCollections(deps.prisma, context.actor, input);
      }),
      get: collectionsEnabled.collections.get.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return getCollection(deps.prisma, context.actor, input.collectionId);
      }),
      create: collectionsEnabled.collections.create.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return createCollection(deps.prisma, context.actor, input, deps.events);
      }),
      update: collectionsEnabled.collections.update.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return updateCollection(deps.prisma, context.actor, input, deps.events);
      }),
      archive: collectionsEnabled.collections.archive.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return archiveCollection(
          deps.prisma,
          context.actor,
          input.collectionId,
          input.archived ?? true,
          deps.events,
        );
      }),
      records: {
        list: collectionsEnabled.collections.records.list.handler(async ({ context, input }) => {
          await requireSpaceMembership(deps.prisma, context.actor);
          return listCollectionRecords(deps.prisma, context.actor, input);
        }),
        save: collectionsEnabled.collections.records.save.handler(async ({ context, input }) => {
          await requireSpaceMembership(deps.prisma, context.actor);
          return saveCollectionRecord(deps.prisma, context.actor, input, deps.events);
        }),
        archive: collectionsEnabled.collections.records.archive.handler(
          async ({ context, input }) => {
            await requireSpaceMembership(deps.prisma, context.actor);
            return archiveCollectionRecord(
              deps.prisma,
              context.actor,
              input.collectionId,
              input.recordId,
              input.archived,
              deps.events,
            );
          },
        ),
        relations: collectionsEnabled.collections.records.relations.handler(
          async ({ context, input }) => {
            await requireSpaceMembership(deps.prisma, context.actor);
            return listCollectionRecordRelations(
              deps.prisma,
              context.actor,
              input.collectionId,
              input.recordId,
            );
          },
        ),
        activities: collectionsEnabled.collections.records.activities.handler(
          async ({ context, input }) => {
            await requireSpaceMembership(deps.prisma, context.actor);
            return listCollectionRecordActivities(
              deps.prisma,
              context.actor,
              input.collectionId,
              input.recordId,
            );
          },
        ),
      },
    },
  };
}
