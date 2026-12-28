import { emitCollectionRecordChanges } from "@rakazo/adapters";
import {
  archiveCollection,
  archiveCollectionRecord,
  createCollection,
  getCollection,
  listCollectionRecordActivities,
  listCollectionRecordRelations,
  listCollectionRecords,
  listCollections,
  pageCollectionRecords,
  saveCollectionRecord,
  updateCollection,
} from "@rakazo/db";
import { requireSpaceMembership } from "../content/space-membership.js";
import type { RouterContext } from "./context.js";

export function collectionsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;

  return {
    collections: {
      list: authed.collections.list.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return listCollections(deps.prisma, context.actor, input);
      }),
      get: authed.collections.get.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return getCollection(deps.prisma, context.actor, input.collectionId);
      }),
      create: authed.collections.create.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return createCollection(deps.prisma, context.actor, input, deps.events);
      }),
      update: authed.collections.update.handler(async ({ context, input }) => {
        await requireSpaceMembership(deps.prisma, context.actor);
        return updateCollection(deps.prisma, context.actor, input, deps.events);
      }),
      archive: authed.collections.archive.handler(async ({ context, input }) => {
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
        list: authed.collections.records.list.handler(async ({ context, input }) => {
          await requireSpaceMembership(deps.prisma, context.actor);
          return listCollectionRecords(deps.prisma, context.actor, input);
        }),
        page: authed.collections.records.page.handler(async ({ context, input }) => {
          await requireSpaceMembership(deps.prisma, context.actor);
          return pageCollectionRecords(deps.prisma, context.actor, input);
        }),
        save: authed.collections.records.save.handler(async ({ context, input }) => {
          await requireSpaceMembership(deps.prisma, context.actor);
          return saveCollectionRecord(
            deps.prisma,
            context.actor,
            input,
            deps.events,
            undefined,
            (change) =>
              emitCollectionRecordChanges(
                { prisma: deps.prisma, jobs: deps.jobs, events: deps.events },
                {
                  spaceId: context.actor.spaceId,
                  botId: null,
                  botName: "User",
                  userId: context.actor.userId,
                },
                [change],
                { deliveryKey: `ui:collection:${change.record.id}:${change.record.updatedAt}` },
              ),
          );
        }),
        archive: authed.collections.records.archive.handler(async ({ context, input }) => {
          await requireSpaceMembership(deps.prisma, context.actor);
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
          await requireSpaceMembership(deps.prisma, context.actor);
          return listCollectionRecordRelations(
            deps.prisma,
            context.actor,
            input.collectionId,
            input.recordId,
            input.page,
          );
        }),
        activities: authed.collections.records.activities.handler(async ({ context, input }) => {
          await requireSpaceMembership(deps.prisma, context.actor);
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
