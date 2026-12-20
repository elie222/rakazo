import { oc } from "@orpc/contract";
import * as z from "zod";
import { CloudAccountConnectSchema, CloudAccountSchema } from "./cloud-accounts.js";
import {
  DeploymentSettingsSchema,
  ServerUpdateApplyResultSchema,
  ServerUpdateCheckSchema,
  ServerUpdateStatusSchema,
} from "./server-updates.js";

export const serverRpc = {
  deployment: {
    get: oc.output(DeploymentSettingsSchema),
    update: oc
      .input(
        z.object({
          signupsEnabled: z.boolean().optional(),
          signupAllowlist: z.array(z.string()).optional(),
          computerHost: z.enum(["docker", "this-mac"]).nullable().optional(),
        }),
      )
      .output(DeploymentSettingsSchema),
  },
  /** Server admins: one cloud token for computers, the default model and app integrations. */
  cloudAccounts: {
    list: oc.output(z.array(CloudAccountSchema)),
    connect: oc.input(CloudAccountConnectSchema).output(z.array(CloudAccountSchema)),
    disconnect: oc
      .input(z.object({ provider: z.string().trim().min(1).max(64) }))
      .output(z.array(CloudAccountSchema)),
  },
  /**
   * Server-admin product updates. When the Compose updater sidecar is configured and reachable,
   * these proxy to its `/state`, `/plan`, and `/apply` endpoints for the official `main` build.
   * Rollback stays on the sidecar for ops only and is not exposed here.
   */
  updater: {
    status: oc.output(ServerUpdateStatusSchema),
    check: oc.output(ServerUpdateCheckSchema),
    apply: oc.output(ServerUpdateApplyResultSchema),
  },
};
