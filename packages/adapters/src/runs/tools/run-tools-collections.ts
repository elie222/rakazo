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
  updateCollection,
  updateWorkspaceCalendarEntry,
} from "@rakazo/db";
import * as z from "zod";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolHandlers } from "./run-tool-gate.js";

function actorOf(ctx: RunContext) {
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
  include_archived: z.boolean().optional(),
});

const CollectionRecordsArgs = z.object({
  collection_id: Id,
  query: z.string().trim().max(200).optional(),
  include_archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const SaveCollectionArgs = z.object({
  collection_id: Id.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  icon: z.string().trim().max(40).nullable().optional(),
  fields: z.array(CollectionFieldSchema).min(1).max(60).optional(),
  views: z.array(CollectionViewSchema).max(20).optional(),
});

const SaveCollectionRecordsArgs = z.object({
  collection_id: Id,
  records: z
    .array(
      z.object({
        record_id: Id.optional(),
        values: CollectionRecordValuesSchema.optional(),
        starts_at: IsoDate.nullable().optional(),
        ends_at: IsoDate.nullable().optional(),
        all_day: z.boolean().optional(),
        keys: z.array(CollectionRecordKeyInputSchema).max(50).optional(),
        relations: z.record(z.string(), z.array(Id).max(100)).optional(),
        archived: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(50),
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
    const actor = actorOf(ctx);
    if (parsed.data.collection_id) {
      const collection = await getCollection(ctx.deps.prisma, actor, parsed.data.collection_id);
      return call.finish({ collection });
    }
    const items = await listCollections(ctx.deps.prisma, actor, {
      includeArchived: parsed.data.include_archived,
    });
    return call.finish({ collections: items });
  },

  collection_records: async (ctx, call) => {
    const parsed = CollectionRecordsArgs.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: "Invalid arguments for collection_records." });
    const records = await listCollectionRecords(ctx.deps.prisma, actorOf(ctx), {
      collectionId: parsed.data.collection_id,
      query: parsed.data.query,
      includeArchived: parsed.data.include_archived,
      limit: parsed.data.limit,
    });
    return call.finish({ records });
  },

  save_collection: async (ctx, call) => {
    const parsed = SaveCollectionArgs.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: "Invalid arguments for save_collection." });
    const actor = actorOf(ctx);
    if (parsed.data.collection_id) {
      const input = UpdateCollectionInput.parse({
        collectionId: parsed.data.collection_id,
        name: parsed.data.name,
        icon: parsed.data.icon,
        fields: parsed.data.fields,
        views: parsed.data.views,
      });
      const collection = await updateCollection(ctx.deps.prisma, actor, input, ctx.deps.events);
      return call.finish({ collection });
    }
    if (!parsed.data.name || !parsed.data.fields) {
      return call.finish({ error: "Creating a collection requires name and fields." });
    }
    const input = CreateCollectionInput.parse({
      name: parsed.data.name,
      icon: parsed.data.icon,
      fields: parsed.data.fields,
      views: parsed.data.views,
      memberOnly: Boolean(ctx.privateMemberUserId),
    });
    const collection = await createCollection(ctx.deps.prisma, actor, input, ctx.deps.events);
    return call.finish({ collection });
  },

  save_collection_records: async (ctx, call) => {
    const parsed = SaveCollectionRecordsArgs.safeParse(call.args);
    if (!parsed.success) {
      return call.finish({ error: "Invalid arguments for save_collection_records." });
    }
    const actor = actorOf(ctx);
    const saved = [];
    for (const item of parsed.data.records) {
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
          parsed.data.collection_id,
          item.record_id,
          item.archived,
          ctx.deps.events,
        );
        saved.push(archived);
        continue;
      }
      const record = await saveCollectionRecord(
        ctx.deps.prisma,
        actor,
        {
          collectionId: parsed.data.collection_id,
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
      );
      if (item.archived === true) {
        const archived = await archiveCollectionRecord(
          ctx.deps.prisma,
          actor,
          parsed.data.collection_id,
          record.id,
          true,
          ctx.deps.events,
        );
        saved.push(archived);
      } else {
        saved.push(record);
      }
    }
    return call.finish({ records: saved });
  },

  workspace_calendar: async (ctx, call) => {
    const parsed = WorkspaceCalendarArgs.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: "Invalid arguments for workspace_calendar." });
    const actor = actorOf(ctx);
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
