import * as z from "zod";

/** Memory choices, in GB, for a local computer. */
export const LOCAL_MEMORY_GB = [2, 4, 6, 8] as const;
/** CPU choices for a local computer. */
export const LOCAL_CPU_COUNTS = [1, 2, 4, 8] as const;
/** Screen timeout choices, in seconds, for a local computer. */
export const LOCAL_SCREEN_TIMEOUT_SECONDS = [15, 30, 60, 120] as const;

const BYTES_PER_GIB = 1024 ** 3;

export const LocalComputerResourcesSchema = z.strictObject({
  memoryGb: z
    .number()
    .positive()
    .refine(
      (gb) => Number.isSafeInteger(gb * BYTES_PER_GIB),
      "Memory must resolve to an exact whole number of bytes",
    ),
  cpus: z.number().int().positive(),
  screenTimeoutSeconds: z.literal(LOCAL_SCREEN_TIMEOUT_SECONDS),
  autoRecovery: z.boolean(),
});
export type LocalComputerResources = z.infer<typeof LocalComputerResourcesSchema>;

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

export const DEFAULT_LOCAL_COMPUTER_RESOURCES: LocalComputerResources = {
  memoryGb: LOCAL_MEMORY_GB[0],
  cpus: LOCAL_CPU_COUNTS[1],
  screenTimeoutSeconds: LOCAL_SCREEN_TIMEOUT_SECONDS[1],
  autoRecovery: true,
};

/**
 * Whether the memory and CPU values are each a preset choice or the provider's configured sizing
 * for that field. Other fields are not checked here.
 */
export function localSizingAllowed(
  resources: LocalComputerResources,
  sizing?: Pick<LocalComputerResources, "memoryGb" | "cpus">,
): boolean {
  const memoryAllowed =
    LOCAL_MEMORY_GB.some((gb) => gb === resources.memoryGb) ||
    resources.memoryGb === sizing?.memoryGb;
  const cpusAllowed =
    LOCAL_CPU_COUNTS.some((cpus) => cpus === resources.cpus) || resources.cpus === sizing?.cpus;
  return memoryAllowed && cpusAllowed;
}
