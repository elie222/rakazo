import { oc } from "@orpc/contract";
import * as z from "zod";
import {
  BrowserSyncConnectResultSchema,
  BrowserSyncHostSchema,
  BrowserSyncServerPatchSchema,
  BrowserSyncStatusSchema,
} from "./browser-sync.js";

export const browserSyncRpc = {
  browserSync: {
    status: oc.output(BrowserSyncStatusSchema),
    connect: oc
      .input(
        z
          .object({
            name: z.string().trim().min(1).max(80).optional(),
          })
          .optional(),
      )
      .output(BrowserSyncConnectResultSchema),
    update: oc.input(BrowserSyncServerPatchSchema).output(BrowserSyncStatusSchema),
    removeSite: oc
      .input(z.object({ siteKey: BrowserSyncHostSchema }))
      .output(BrowserSyncStatusSchema),
    disconnect: oc.output(z.object({ ok: z.literal(true) })),
  },
};
