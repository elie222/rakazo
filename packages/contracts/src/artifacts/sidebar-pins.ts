import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import { PAGE_TITLE_MAX_LENGTH, PageIconColorSchema } from "./pages.js";

const SidebarPinPageSchema = z.strictObject({
  id: Id,
  title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  icon: z.string().nullable(),
  iconColor: PageIconColorSchema.nullable(),
  botId: Id.nullable(),
  groupId: Id.nullable(),
});

export const SidebarPinSchema = z.strictObject({
  id: Id,
  pageId: Id,
  position: z.number(),
  createdAt: IsoDate,
  page: SidebarPinPageSchema,
});
export type SidebarPin = z.infer<typeof SidebarPinSchema>;
