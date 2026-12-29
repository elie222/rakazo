import { deploymentModelChangesScope } from "@rakazo/db";
import {
  createAnnouncement,
  listAnnouncements,
  markAnnouncementsRead,
  removeAnnouncement,
  updateAnnouncement,
} from "../announcements/announcements.js";
import { requireAdmin } from "../auth/admins.js";
import type { RouterContext } from "./context.js";

export function announcementsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const changed = () =>
    deps.events.publishSpaceChange?.(deploymentModelChangesScope, "announcements");
  return {
    announcements: {
      list: authed.announcements.list.handler(({ context }) =>
        listAnnouncements(deps, context.actor),
      ),
      markRead: authed.announcements.markRead.handler(async ({ context }) => {
        await markAnnouncementsRead(deps.prisma, context.actor);
        return { ok: true as const };
      }),
      create: authed.announcements.create.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        const created = await createAnnouncement(deps.prisma, context.actor, input);
        await changed();
        return created;
      }),
      update: authed.announcements.update.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        const updated = await updateAnnouncement(deps.prisma, input);
        await changed();
        return updated;
      }),
      remove: authed.announcements.remove.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        await removeAnnouncement(deps.prisma, input.id);
        await changed();
        return { ok: true as const };
      }),
    },
  };
}
