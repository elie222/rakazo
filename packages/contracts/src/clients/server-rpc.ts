import { oc } from "@orpc/contract";
import * as z from "zod";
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
