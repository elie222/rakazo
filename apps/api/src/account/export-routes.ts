import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { Auth } from "@rakazo/auth";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { mountBotsExportRoute } from "../bots/bot-export.js";
import { mountArtifactContentRoute } from "../content/artifact-content-route.js";
import type { AccountExportStores } from "./account-export.js";
import { mountAccountExportRoute } from "./account-export.js";
import { mountAuditExportRoute } from "./audit-export.js";

/**
 * The downloads: a whole account, an organization's audit log, a Space's chosen bots,
 * and a stored file that does not fit in a JSON reply.
 */
export function mountExportRoutes(
  app: Hono,
  deps: AccountExportStores & {
    artifacts: ArtifactStore;
    prisma: PrismaClient;
    auth: Pick<
      Auth,
      | "readAccountExportToken"
      | "spendAccountExportToken"
      | "issueBotsExportToken"
      | "consumeBotsExportToken"
    >;
    sessionActor: (request: Request) => Promise<Actor | null>;
    env: Parameters<typeof isTrustedOrigin>[1];
  },
): void {
  mountAccountExportRoute(app, deps);
  mountAuditExportRoute(app, deps);
  mountBotsExportRoute(app, deps);
  mountArtifactContentRoute(app, deps);
}
