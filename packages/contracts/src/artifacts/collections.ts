import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import { PageIconColorSchema } from "./pages.js";
import { COLLECTION_NAME_MAX_LENGTH } from "./sidebar-pins.js";

export const CALENDAR_COLLECTION_KIND = "calendar";

const CollectionFieldTypeSchema = z.enum([
  "text",
  "number",
  "select",
  "multi_select",
  "boolean",
  "date",
  "url",
  "email",
  "phone",
  "relation",
]);

const CollectionFieldOptionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(80),
  color: z.string().trim().max(40).optional(),
});

export const CollectionFieldSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  type: CollectionFieldTypeSchema,
  required: z.boolean().optional(),
  primary: z.boolean().optional(),
  options: z.array(CollectionFieldOptionSchema).max(50).optional(),
  targetCollectionId: Id.optional(),
});
export type CollectionField = z.infer<typeof CollectionFieldSchema>;

const CollectionViewTypeSchema = z.enum(["table", "board", "calendar", "list"]);
export type CollectionViewType = z.infer<typeof CollectionViewTypeSchema>;

export const CollectionViewSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  type: CollectionViewTypeSchema,
  groupByFieldId: z.string().trim().max(80).optional(),
  sortByFieldId: z.string().trim().max(80).optional(),
  sortDirection: z.enum(["asc", "desc"]).optional(),
  visibleFieldIds: z.array(z.string().trim().max(80)).max(60).optional(),
});
export type CollectionView = z.infer<typeof CollectionViewSchema>;

export const CollectionRecordKeyKindSchema = z.enum([
  "email",
  "phone",
  "domain",
  "handle",
  "source",
]);
export type CollectionRecordKeyKind = z.infer<typeof CollectionRecordKeyKindSchema>;

export const CollectionRecordKeyInputSchema = z.object({
  kind: CollectionRecordKeyKindSchema,
  value: z.string().trim().min(1).max(255),
});
export type CollectionRecordKeyInput = z.infer<typeof CollectionRecordKeyInputSchema>;

export const CollectionSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string().max(COLLECTION_NAME_MAX_LENGTH),
  icon: z.string().nullable(),
  iconColor: PageIconColorSchema.nullable(),
  createdByBotId: Id.nullable(),
  createdByUserId: Id.nullable(),
  memberUserId: Id.nullable(),
  kind: z.string().nullable(),
  fields: z.array(CollectionFieldSchema),
  views: z.array(CollectionViewSchema),
  archivedAt: IsoDate.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
  recordCount: z.number().int().nonnegative().optional(),
  pinned: z.boolean().optional(),
});
export type Collection = z.infer<typeof CollectionSchema>;

export const CollectionRecordValuesSchema = z.record(z.string(), z.unknown());

export const CollectionRecordRelationLinkSchema = z.object({
  fieldId: z.string(),
  direction: z.enum(["outgoing", "incoming"]),
  recordId: Id,
  collectionId: Id,
  collectionName: z.string(),
  title: z.string(),
});
export type CollectionRecordRelationLink = z.infer<typeof CollectionRecordRelationLinkSchema>;

export const CollectionRecordActivitySchema = z.object({
  id: Id,
  recordId: Id,
  kind: z.string(),
  sourceId: z.string(),
  occurredAt: IsoDate,
  createdAt: IsoDate,
});
export type CollectionRecordActivity = z.infer<typeof CollectionRecordActivitySchema>;

export const CollectionRecordSchema = z.object({
  id: Id,
  collectionId: Id,
  spaceId: Id,
  values: CollectionRecordValuesSchema,
  startsAt: IsoDate.nullable(),
  endsAt: IsoDate.nullable(),
  allDay: z.boolean(),
  keys: z.array(CollectionRecordKeyInputSchema),
  relations: z.array(CollectionRecordRelationLinkSchema).optional(),
  createdByBotId: Id.nullable(),
  createdByUserId: Id.nullable(),
  archivedAt: IsoDate.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type CollectionRecord = z.infer<typeof CollectionRecordSchema>;

export const CreateCollectionInput = z.object({
  name: z.string().trim().min(1).max(COLLECTION_NAME_MAX_LENGTH),
  icon: z.string().trim().max(40).nullable().optional(),
  iconColor: PageIconColorSchema.nullable().optional(),
  kind: z.string().trim().min(1).max(60).nullable().optional(),
  memberOnly: z.boolean().optional(),
  fields: z.array(CollectionFieldSchema).min(1).max(60),
  views: z.array(CollectionViewSchema).max(20).optional(),
});
export type CreateCollectionInput = z.infer<typeof CreateCollectionInput>;

export const UpdateCollectionInput = z.object({
  expectedUpdatedAt: z.iso.datetime().optional(),
  collectionId: Id,
  name: z.string().trim().min(1).max(COLLECTION_NAME_MAX_LENGTH).optional(),
  icon: z.string().trim().max(40).nullable().optional(),
  iconColor: PageIconColorSchema.nullable().optional(),
  fields: z.array(CollectionFieldSchema).min(1).max(60).optional(),
  views: z.array(CollectionViewSchema).max(20).optional(),
});
export type UpdateCollectionInput = z.infer<typeof UpdateCollectionInput>;

export const ListCollectionRecordsInput = z.object({
  collectionId: Id,
  recordId: Id.optional(),
  query: z.string().trim().max(200).optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type ListCollectionRecordsInput = z.infer<typeof ListCollectionRecordsInput>;

const CollectionRecordCursorSchema = z.object({ id: Id, updatedAt: IsoDate });
export type CollectionRecordCursor = z.infer<typeof CollectionRecordCursorSchema>;

export const PageCollectionRecordsInput = ListCollectionRecordsInput.extend({
  cursor: CollectionRecordCursorSchema.optional(),
});
export type PageCollectionRecordsInput = z.infer<typeof PageCollectionRecordsInput>;

export interface CollectionRecordPage {
  /** May be empty with a `nextCursor`: a search reads a bounded number of records per request. */
  items: CollectionRecord[];
  nextCursor: CollectionRecordCursor | null;
}
/** Annotated by name: spelled out in `appContract`, its type exceeds the compiler's size limit. */
export const CollectionRecordPageSchema: z.ZodType<CollectionRecordPage> = z.object({
  items: z.array(CollectionRecordSchema),
  nextCursor: CollectionRecordCursorSchema.nullable(),
});

export const SaveCollectionRecordInput = z.object({
  collectionId: Id,
  recordId: Id.optional(),
  values: CollectionRecordValuesSchema,
  startsAt: IsoDate.nullable().optional(),
  endsAt: IsoDate.nullable().optional(),
  allDay: z.boolean().optional(),
  keys: z.array(CollectionRecordKeyInputSchema).max(50).optional(),
  relations: z.record(z.string(), z.array(Id).max(100)).optional(),
  unarchive: z.boolean().optional(),
});
export type SaveCollectionRecordInput = z.infer<typeof SaveCollectionRecordInput>;

export const ArchiveCollectionRecordInput = z.object({
  collectionId: Id,
  recordId: Id,
  archived: z.boolean().default(true),
});
export type ArchiveCollectionRecordInput = z.infer<typeof ArchiveCollectionRecordInput>;

/** Default fields for a new list created from web or mobile. */
export function defaultCollectionFields(
  labels: {
    title: string;
    status: string;
    open: string;
    inProgress: string;
    done: string;
    notes: string;
  },
  withStatus: boolean,
): CollectionField[] {
  return [
    { id: "title", name: labels.title, type: "text", primary: true, required: true },
    ...(withStatus
      ? [
          {
            id: "status",
            name: labels.status,
            type: "select" as const,
            options: [
              { id: "open", label: labels.open },
              { id: "in_progress", label: labels.inProgress },
              { id: "done", label: labels.done },
            ],
          },
        ]
      : []),
    { id: "notes", name: labels.notes, type: "text" },
  ];
}
