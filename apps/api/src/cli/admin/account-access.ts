import { isMessagingEmail } from "@rakazo/core";
import { accountPreferencesChangesScope, recordSecurityEvent, spaceChangesTopic } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { isAdmin } from "../../auth/admins.js";
import { adminAccountTarget, findAdminAccountByTarget } from "./account-target.js";
import type { AdminCommand } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

export const messagingAccessCommand = accessCommand(["messaging", "access"], "canManageMessaging");
export const serverAdminCommand = accessCommand(["server-admin"], "serverAdmin");

function accessCommand(path: string[], field: "canManageMessaging" | "serverAdmin"): AdminCommand {
  return {
    path,
    usage: "<grant|revoke> <email|userId>",
    flags: [],
    parse: ([action, rawTarget, ...extra]) => {
      const target = adminAccountTarget(rawTarget);
      if (!target || extra.length || (action !== "grant" && action !== "revoke")) return null;
      return async ({ prisma, env, realtime }) => {
        const user = await findAdminAccountByTarget(prisma, target);
        const grant = action === "grant";
        if (grant && isMessagingEmail(user.email))
          throw new AdminCommandError("Choose an account with a verified email");
        const result = await prisma.user.updateMany({
          where: {
            id: user.id,
            ...(grant && {
              email: user.email,
              emailVerified: true,
              deactivatedAt: null,
              accountTeardownStarted: false,
            }),
          },
          data: { [field]: grant },
        });
        if (!result.count) throw new AdminCommandError("Account unavailable or email unverified");
        await recordSecurityEvent({
          type: "deployment.settings.changed",
          userId: user.id,
          metadata: { by: "operator", changed: field, action },
        });
        if (realtime)
          await bestEffort(
            "publish account access change",
            realtime.publish(
              spaceChangesTopic(accountPreferencesChangesScope(user.id)),
              "preferences",
            ),
          );
        const admin = await isAdmin({ prisma, env }, user.id);
        if (field === "serverAdmin") {
          return {
            text: grant
              ? "Server admin access granted. Reload Settings."
              : admin
                ? "Grant removed. Remove the address from RAKAZO_ADMIN_EMAILS to revoke server admin access."
                : "Server admin access revoked.",
            json: { userId: user.id, granted: grant, admin },
          };
        }
        return {
          text: grant
            ? "Messaging access granted. Reload Settings → Messaging."
            : admin
              ? "Messaging grant removed. Server admins retain access."
              : "Messaging access revoked.",
          json: { userId: user.id, granted: grant, admin },
        };
      };
    },
  };
}
