import type { Auth } from "@rakazo/auth";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";
import { mountBotsExportRoute } from "../bots/bot-export.js";
import type { AccountExportStores } from "./account-export.js";
import { mountAccountExportRoute } from "./account-export.js";
import { mountAuditExportRoute } from "./audit-export.js";

/** The downloads: a whole account, an organization's audit log, and a Space's chosen bots. */
export function mountExportRoutes(
  app: Hono,
  deps: AccountExportStores & {
    prisma: PrismaClient;
    auth: Pick<
      Auth,
      | "consumeAccountExportToken"
      | "issueBotsExportToken"
      | "readBotsExportToken"
      | "consumeBotsExportToken"
    >;
    sessionActor: (request: Request) => Promise<Actor | null>;
  },
): void {
  mountAccountExportRoute(app, deps);
  mountAuditExportRoute(app, deps);
  mountBotsExportRoute(app, deps);
}
