import {
  CalendarEntryStatusSchema,
  CollectionFieldSchema,
  CollectionRecordKeyInputSchema,
  CollectionRecordValuesSchema,
  CollectionViewSchema,
  CreateCollectionInput,
  Id,
  IsoDate,
  UpdateCollectionInput,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { CollectionRecordChange } from "@rakazo/db";
import {
  archiveCollectionRecord,
  createCollection,
  createWorkspaceCalendarEntry,
  deleteWorkspaceCalendarEntry,
  getCollection,
  listCollectionRecords,
  listCollections,
  listWorkspaceCalendarRange,
  saveCollectionRecord,
  summarizeCollection,
  updateCollection,
  updateWorkspaceCalendarEntry,
} from "@rakazo/db";
import * as z from "zod";
import { emitCollectionRecordChanges } from "../../events/space-events.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolHandlers } from "./run-tool-gate.js";

export function collectionActorOf(ctx: RunContext) {
  return {
    spaceId: ctx.run.spaceId,
    userId: ctx.privateMemberUserId ?? ctx.run.userId,
    botId: ctx.bot.id,
    spaceOnly: ctx.privateMemberUserId === null,
    privateWritesOnly: ctx.privateMemberUserId !== null,
  };
}

const CollectionsArgs = z.object({
  collection_id: Id.optional(),
  query: z.string().trim().max(200).optional(),
  include_archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  summary: z
    .object({
      number_field: z.string().optional(),
      group_by: z.string().optional(),
      date_field: z.string().optional(),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
    })
    .optional(),
});

const CollectionRecordWriteItem = z.object({
  record_id: Id.optional(),
  values: CollectionRecordValuesSchema.optional(),
  starts_at: IsoDate.nullable().optional(),
  ends_at: IsoDate.nullable().optional(),
  all_day: z.boolean().optional(),
  keys: z.array(CollectionRecordKeyInputSchema).max(50).optional(),
  relations: z.record(z.string(), z.array(Id).max(100)).optional(),
  archived: z.boolean().optional(),
});

const SaveCollectionArgs = z.object({
  collection_id: Id.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  icon: z.string().trim().max(40).nullable().optional(),
  fields: z.array(CollectionFieldSchema).min(1).max(60).optional(),
  views: z.array(CollectionViewSchema).max(20).optional(),
  records: z.array(CollectionRecordWriteItem).min(1).max(50).optional(),
});

const WorkspaceCalendarArgs = z.object({
  action: z.enum(["range", "create", "update", "delete"]).default("range"),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  include_cancelled: z.boolean().optional(),
  record_id: Id.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  starts_at: IsoDate.optional(),
  ends_at: IsoDate.nullable().optional(),
  all_day: z.boolean().optional(),
  notes: z.string().max(4000).nullable().optional(),
  status: CalendarEntryStatusSchema.optional(),
});

export const collectionTools: ToolHandlers = {
  collections: async (ctx, call) => {
    const parsed = CollectionsArgs.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: "Invalid arguments for collections." });
    const actor = collectionActorOf(ctx);
    const { summary } = parsed.data;
    if (parsed.data.collection_id && summary) {
      return call.finish({
        summary: await summarizeCollection(ctx.deps.prisma, actor, parsed.data.collection_id, {
          numberField: summary.number_field,
          groupBy: summary.group_by,
          dateField: summary.date_field,
          from: summary.from,
          to: summary.to,
        }),
      });
    }
    if (parsed.data.collection_id) {
      const [collection, records] = await Promise.all([
        getCollection(ctx.deps.prisma, actor, parsed.data.collection_id),
        listCollectionRecords(ctx.deps.prisma, actor, {
          collectionId: parsed.data.collection_id,
          query: parsed.data.query,
          includeArchived: parsed.data.include_archived,
          limit: parsed.data.limit,
        }),
      ]);
      return call.finish({ collection, records });
    }
    const items = await listCollections(ctx.deps.prisma, actor, {
      includeArchived: parsed.data.include_archived,
    });
    return call.finish({ collections: items });
  },

  save_collection: async (ctx, call) => {
    const parsed = SaveCollectionArgs.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: "Invalid arguments for save_collection." });
    const actor = collectionActorOf(ctx);
    const { collection_id, name, icon, fields, views, records } = parsed.data;
    const hasSchemaUpdate =
      name !== undefined || icon !== undefined || fields !== undefined || views !== undefined;

    let collection: Awaited<ReturnType<typeof createCollection>> | undefined;
    let targetCollectionId = collection_id;
    if (collection_id) {
      if (hasSchemaUpdate) {
        const input = UpdateCollectionInput.parse({
          collectionId: collection_id,
          name,
          icon,
          fields,
          views,
        });
        collection = await updateCollection(ctx.deps.prisma, actor, input, ctx.deps.events);
      } else if (!records) {
        return call.finish({
          error: "Provide schema fields (name/icon/fields/views) or records to save.",
        });
      }
    } else {
      if (!name || !fields) {
        return call.finish({ error: "Creating a collection requires name and fields." });
      }
      const input = CreateCollectionInput.parse({
        name,
        icon,
        fields,
        views,
        memberOnly: Boolean(ctx.privateMemberUserId),
      });
      collection = await createCollection(ctx.deps.prisma, actor, input, ctx.deps.events);
      targetCollectionId = collection.id;
    }

    const savedRecords = [];
    const recordChanges: CollectionRecordChange[] = [];
    let refusal: string | undefined;
    try {
      if (records && targetCollectionId) {
        for (const item of records) {
          if (
            item.archived !== undefined &&
            item.record_id &&
            item.values === undefined &&
            item.starts_at === undefined &&
            item.ends_at === undefined &&
            item.all_day === undefined &&
            item.keys === undefined &&
            item.relations === undefined
          ) {
            const archived = await archiveCollectionRecord(
              ctx.deps.prisma,
              actor,
              targetCollectionId,
              item.record_id,
              item.archived,
              ctx.deps.events,
            );
            savedRecords.push(archived);
            continue;
          }
          const record = await saveCollectionRecord(
            ctx.deps.prisma,
            actor,
            {
              collectionId: targetCollectionId,
              recordId: item.record_id,
              values: item.values ?? {},
              startsAt: item.starts_at,
              endsAt: item.ends_at,
              allDay: item.all_day,
              keys: item.keys,
              relations: item.relations,
              unarchive: item.archived === false,
            },
            ctx.deps.events,
            undefined,
            (change) => {
              recordChanges.push(change);
            },
          );
          if (item.archived === true) {
            const archived = await archiveCollectionRecord(
              ctx.deps.prisma,
              actor,
              targetCollectionId,
              record.id,
              true,
              ctx.deps.events,
            );
            savedRecords.push(archived);
          } else {
            savedRecords.push(record);
          }
        }
      }
    } catch (error) {
      // A lone record with nothing else kept has no partial result to report.
      if (!(error instanceof ClientError) || !records || (records.length === 1 && !collection))
        throw error;
      // Without what was kept, the bot would create the list and records again.
      refusal = `Saved ${savedRecords.length} of ${records.length} records. Record ${savedRecords.length + 1} was refused: ${error.message}. Send only that one and any after it, with collection_id ${targetCollectionId}.`;
    } finally {
      if (recordChanges.length > 0) {
        await emitCollectionRecordChanges(
          ctx.deps,
          {
            spaceId: ctx.run.spaceId,
            botId: ctx.bot.id,
            botName: ctx.bot.name,
            userId: ctx.run.userId,
            sourceMessageId: ctx.run.sourceMessageId,
          },
          recordChanges,
          { deliveryKey: call.effectKey, secrets: ctx.secrets },
        );
      }
    }

    return call.finish({
      // First, so clipping a large result cannot drop it.
      ...(refusal ? { error: refusal } : {}),
      ...(collection ? { collection } : {}),
      ...(records ? { records: savedRecords } : {}),
    });
  },

  workspace_calendar: async (ctx, call) => {
    const parsed = WorkspaceCalendarArgs.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: "Invalid arguments for workspace_calendar." });
    const actor = collectionActorOf(ctx);
    const data = parsed.data;
    if (data.action === "range") {
      if (!data.from || !data.to) {
        return call.finish({ error: "Calendar range requires from and to ISO-8601 timestamps." });
      }
      const entries = await listWorkspaceCalendarRange(ctx.deps.prisma, actor, {
        from: new Date(data.from),
        to: new Date(data.to),
        includeCancelled: data.include_cancelled,
      });
      return call.finish({ entries });
    }
    if (data.action === "create") {
      if (!data.title || !data.starts_at) {
        return call.finish({ error: "Creating a calendar entry requires title and starts_at." });
      }
      const entry = await createWorkspaceCalendarEntry(
        ctx.deps.prisma,
        actor,
        {
          title: data.title,
          startsAt: data.starts_at,
          endsAt: data.ends_at ?? null,
          allDay: data.all_day ?? false,
          notes: data.notes ?? null,
          status: data.status ?? "planned",
        },
        { memberUserId: ctx.privateMemberUserId ?? null, events: ctx.deps.events },
      );
      return call.finish({ entry });
    }
    if (data.action === "update") {
      if (!data.record_id) {
        return call.finish({ error: "Updating a calendar entry requires record_id." });
      }
      const entry = await updateWorkspaceCalendarEntry(
        ctx.deps.prisma,
        actor,
        {
          recordId: data.record_id,
          title: data.title,
          startsAt: data.starts_at,
          endsAt: data.ends_at,
          allDay: data.all_day,
          notes: data.notes,
          status: data.status,
        },
        ctx.deps.events,
      );
      return call.finish({ entry });
    }
    if (!data.record_id) {
      return call.finish({ error: "Deleting a calendar entry requires record_id." });
    }
    await deleteWorkspaceCalendarEntry(ctx.deps.prisma, actor, data.record_id, ctx.deps.events);
    return call.finish({ ok: true });
  },
};
