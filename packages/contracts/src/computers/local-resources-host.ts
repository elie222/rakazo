import * as z from "zod";
import { LocalComputerResourcesSchema } from "./local-resources.js";

// Only the API and the desktop app parse these. Their own module keeps them out of web startup.

/** Native main's local resources request: omit `resources` to read and pass null to reset. */
export const LocalComputerResourcesRequestSchema = z.strictObject({
  resources: LocalComputerResourcesSchema.nullable().optional(),
});
export type LocalComputerResourcesRequest = z.infer<typeof LocalComputerResourcesRequestSchema>;

/** Local defaults and capacity reported to native main; outer unknown fields are stripped. */
export const LocalComputerResourcesStateSchema = z.object({
  defaults: LocalComputerResourcesSchema,
  inheritedCount: z.number().int().nonnegative(),
  overriddenMemoryGb: z.number().nonnegative(),
  hostMemoryGb: z.number().nonnegative(),
  reservedMemoryGb: z.number().int().nonnegative(),
  /** Rounded memory held by error or quarantined computers; omitted when zero. */
  retainedMemoryGb: z.number().int().nonnegative().optional(),
});
export type LocalComputerResourcesState = z.infer<typeof LocalComputerResourcesStateSchema>;
