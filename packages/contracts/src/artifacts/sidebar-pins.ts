import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import { PAGE_TITLE_MAX_LENGTH, PageIconColorSchema } from "./pages.js";

export const COLLECTION_NAME_MAX_LENGTH = 120;
export const MAX_SIDEBAR_PINS = 200;

const SidebarPinPageSchema = z.strictObject({
  id: Id,
  title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  icon: z.string().nullable(),
  iconColor: PageIconColorSchema.nullable(),
  botId: Id.nullable(),
  groupId: Id.nullable(),
});

const SidebarPinCollectionSchema = z.strictObject({
  id: Id,
  name: z.string().max(COLLECTION_NAME_MAX_LENGTH),
  icon: z.string().nullable(),
  iconColor: PageIconColorSchema.nullable(),
  kind: z.string().nullable(),
});

export const SidebarPinTargetInput = z
  .strictObject({
    pageId: Id.optional(),
    collectionId: Id.optional(),
  })
  .refine((value) => Boolean(value.pageId) !== Boolean(value.collectionId), {
    message: "Provide either pageId or collectionId",
  });
export type SidebarPinTarget = z.infer<typeof SidebarPinTargetInput>;

export const SidebarPinSchema = z.strictObject({
  id: Id,
  pageId: Id.nullable(),
  collectionId: Id.nullable(),
  position: z.number(),
  createdAt: IsoDate,
  page: SidebarPinPageSchema.nullable(),
  collection: SidebarPinCollectionSchema.nullable(),
});
export type SidebarPin = z.infer<typeof SidebarPinSchema>;
