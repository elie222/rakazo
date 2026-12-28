import * as z from "zod";
import { Id, IsoDate } from "../ids.js";

export const ANNOUNCEMENT_TITLE_MAX_LENGTH = 120;
export const ANNOUNCEMENT_BODY_MAX_LENGTH = 20_000;
export const ANNOUNCEMENT_LIST_MAX = 200;

export const AnnouncementSchema = z.strictObject({
  id: Id,
  title: z.string().max(ANNOUNCEMENT_TITLE_MAX_LENGTH),
  body: z.string().max(ANNOUNCEMENT_BODY_MAX_LENGTH),
  pinned: z.boolean(),
  authorName: z.string().nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
  unread: z.boolean(),
});
export type Announcement = z.infer<typeof AnnouncementSchema>;

export const AnnouncementFeedSchema = z.strictObject({
  items: z.array(AnnouncementSchema),
  unreadCount: z.number().int().nonnegative(),
  canManage: z.boolean(),
});
export type AnnouncementFeed = z.infer<typeof AnnouncementFeedSchema>;

export const AnnouncementWriteInput = z.strictObject({
  title: z.string().trim().min(1).max(ANNOUNCEMENT_TITLE_MAX_LENGTH),
  body: z.string().trim().min(1).max(ANNOUNCEMENT_BODY_MAX_LENGTH),
  pinned: z.boolean().optional(),
});
export type AnnouncementWrite = z.infer<typeof AnnouncementWriteInput>;

export const AnnouncementUpdateInput = AnnouncementWriteInput.extend({
  id: Id,
});

export function announcementDraft(item: Pick<Announcement, "title" | "body" | "pinned"> | null) {
  return {
    title: item?.title ?? "",
    body: item?.body ?? "",
    pinned: item?.pinned ?? false,
  };
}

export function announcementWrite(title: string, body: string, pinned: boolean): AnnouncementWrite {
  return { title: title.trim(), body: body.trim(), pinned };
}

export function announcementDraftReady(title: string, body: string) {
  return title.trim().length > 0 && body.trim().length > 0;
}
