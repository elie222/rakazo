import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import { CollectionFieldSchema } from "./collections.js";
import { PAGE_SOURCE_ID_MAX_LENGTH } from "./page-live.js";

/** A page connects to at most this many lists. */
export const PAGE_COLLECTIONS_MAX = 8;
/** The most records of one list a page loads; past this it says the list is cut off. */
export const PAGE_COLLECTION_RECORDS_MAX = 5_000;

const PageCollectionOperationSchema = z.enum(["create", "update", "delete"]);
export type PageCollectionOperation = z.infer<typeof PageCollectionOperationSchema>;

/**
 * What a page's `collection` declaration may hold: the list, the fields the page sees (all of
 * them when absent) and what readers who may edit can do. Fixed when the page is saved; a
 * reader's request names only the source.
 */
export const PageCollectionBindingSchema = z.strictObject({
  collection: Id,
  fields: z.array(z.string().trim().min(1).max(80)).min(1).max(60).optional(),
  allow: z.array(PageCollectionOperationSchema).max(3).optional(),
});
export type PageCollectionBinding = z.infer<typeof PageCollectionBindingSchema>;

const PageCollectionSourceSchema = z.strictObject({
  pageId: Id,
  sourceId: z.string().min(1).max(PAGE_SOURCE_ID_MAX_LENGTH),
});

const PageRecordSchema = z.strictObject({
  id: Id,
  /** By field id; links to other records are lists of their ids. */
  values: z.record(z.string(), z.unknown()),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type PageRecord = z.infer<typeof PageRecordSchema>;

const PageCollectionFieldSchema = CollectionFieldSchema.omit({ targetCollectionId: true }).extend({
  /** For a link to another list: the page's own source for that list, when it has one. */
  source: z.string().optional(),
});
export type PageCollectionField = z.infer<typeof PageCollectionFieldSchema>;

export const ReadPageCollectionInputSchema = PageCollectionSourceSchema.extend({
  cursor: z.string().min(1).max(200).optional(),
});
export type ReadPageCollectionInput = z.infer<typeof ReadPageCollectionInputSchema>;

export const PageCollectionReadSchema = z.strictObject({
  name: z.string(),
  fields: z.array(PageCollectionFieldSchema),
  records: z.array(PageRecordSchema),
  nextCursor: z.string().nullable(),
  /** What this reader may do here: what the page allows and their access to it permits. */
  can: z.array(PageCollectionOperationSchema),
});
export type PageCollectionRead = z.infer<typeof PageCollectionReadSchema>;

const values = z
  .record(z.string().max(80), z.unknown())
  .refine((record) => Object.keys(record).length <= 60, "Too many values");

const PageCollectionChangeSchema = z.discriminatedUnion("kind", [
  /** The nonce makes a repeated request add the record once. */
  z.strictObject({
    kind: z.literal("create"),
    clientNonce: z.string().min(8).max(100),
    values,
  }),
  z.strictObject({ kind: z.literal("update"), recordId: Id, values }),
  z.strictObject({ kind: z.literal("delete"), recordId: Id }),
  z.strictObject({ kind: z.literal("restore"), recordId: Id }),
]);
export type PageCollectionChange = z.infer<typeof PageCollectionChangeSchema>;

export const WritePageCollectionInputSchema = PageCollectionSourceSchema.extend({
  change: PageCollectionChangeSchema,
});
export type WritePageCollectionInput = z.infer<typeof WritePageCollectionInputSchema>;

/** The record as it now is; null once deleted. */
export const PageCollectionWriteSchema = z.strictObject({ record: PageRecordSchema.nullable() });
export type PageCollectionWrite = z.infer<typeof PageCollectionWriteSchema>;

/** An installed app names only the source: its page is its token's. */
export const PageAppCollectionReadBodySchema = ReadPageCollectionInputSchema.omit({ pageId: true });
export const PageAppCollectionWriteBodySchema = WritePageCollectionInputSchema.omit({
  pageId: true,
});

/** A content-free sign that one of the page's lists may have changed. */
export const PageCollectionsTickSchema = z.strictObject({ type: z.enum(["tick", "heartbeat"]) });
export type PageCollectionsTick = z.infer<typeof PageCollectionsTickSchema>;
