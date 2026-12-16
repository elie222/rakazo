import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthEnv, DirectoryAccountChange } from "@rakazo/auth";
import { CLIENT_IP_HEADER, createDirectory } from "@rakazo/auth";
import { createSerialQueue } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  enrollOrganizationMember,
  recordAuditEventInTransaction,
  spaceCreationOptions,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import type { AccountStatusDeps } from "../account/account-status.js";
import { settleDirectoryChange } from "../account/account-status.js";
import type { AppEnv } from "../env.js";
import { requestClientIp, withClientIp } from "../http/client-ip.js";
import type { RouterDeps } from "../router.js";
import { authLibraryLogger, withAuthLibraryFailures } from "./auth-library-failures.js";

/** SCIM provisioning from the identity provider; undefined when no bearer token is configured. */
export async function scimDirectory(
  prisma: PrismaClient,
  env: Pick<AppEnv, "scimBearerToken" | "authSecret" | "authUrl">,
) {
  if (!env.scimBearerToken) return undefined;
  // A SCIM request records the accounts it turned off or on; the route settles them after commit.
  const directoryChanges = new AsyncLocalStorage<DirectoryAccountChange[]>();
  const directory = await createDirectory(prisma, {
    token: env.scimBearerToken,
    secret: env.authSecret,
    baseURL: env.authUrl,
    ipAddressHeader: CLIENT_IP_HEADER,
    logger: authLibraryLogger("directory.request.failed"),
    onAccountChange: (change) => directoryChanges.getStore()?.push(change),
  });
  return {
    mount(app: Hono, settle: AccountStatusDeps) {
      app.on(["GET", "POST", "PUT", "PATCH", "DELETE"], "/api/auth/scim/v2/*", async (c) => {
        const changes: DirectoryAccountChange[] = [];
        const response = await directoryChanges.run(changes, () =>
          withAuthLibraryFailures(() =>
            directory.handler(withClientIp(c.req.raw, requestClientIp(c))),
          ),
        );
        // A retried write reports an account again; the last report per account stands.
        const latest = new Map(changes.map((change) => [change.userId, change]));
        let unfinished = false;
        for (const change of latest.values())
          await settleDirectoryChange(settle, change).catch((error) => {
            unfinished = true;
            // Sign-in and runs are already refused. A retried update finishes the rest; after a
            // delete, the operator's `account-status.js deactivate` does.
            getLogger().error("directory.account_change.unfinished", error, {
              "user.id": change.userId,
            });
          });
        if (unfinished) {
          // The directory change committed. Failing the request makes the provider retry it.
          return c.json(
            {
              schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
              status: "500",
              detail: "Could not finish the change; retry it",
            },
            500,
            { "content-type": "application/scim+json" },
          );
        }
        return response;
      });
    },
  };
}

export function organizationEnrollment(
  enrollmentOrganizationId: string | undefined,
  { prisma, events, billing }: Pick<RouterDeps, "prisma" | "events" | "billing">,
): AuthEnv["enrollMember"] {
  if (!enrollmentOrganizationId) return undefined;
  // This hook serves one organization. Wait here before taking a pool connection while
  // a previous join wraps keys. The transaction lock still coordinates other API processes.
  let join: ReturnType<typeof createSerialQueue> | undefined;
  return async (input) => {
    // Both Spaces can need a key wrap. Resolve the provider deadline only on first use.
    join ??= createSerialQueue(spaceCreationOptions(prisma, 2, 10_000).timeout);
    const joined = await join(() =>
      enrollOrganizationMember(prisma, {
        ...input,
        organizationId: enrollmentOrganizationId,
        recordAudit: recordAuditEventInTransaction,
      }),
    );
    if (joined) {
      void events.publishRosterChange?.({
        spaceIds: joined.enrolledSpaceIds,
        userIds: [input.userId],
      });
      void events.publishOrganizationChange?.(enrollmentOrganizationId, [input.userId]);
      void bestEffort("seat count after enrollment", billing?.syncSeats(enrollmentOrganizationId));
    }
    return Boolean(joined);
  };
}
