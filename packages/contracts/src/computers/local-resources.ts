import * as z from "zod";

/** Memory choices, in GB, for a local computer. */
export const LOCAL_MEMORY_GB = [2, 4, 6, 8] as const;
/** CPU choices for a local computer. */
export const LOCAL_CPU_COUNTS = [1, 2, 4, 8] as const;
/** Screen timeout choices, in seconds, for a local computer. */
export const LOCAL_SCREEN_TIMEOUT_SECONDS = [15, 30, 60, 120] as const;

export const LocalComputerResourcesSchema = z.strictObject({
  memoryGb: z.literal(LOCAL_MEMORY_GB),
  cpus: z.literal(LOCAL_CPU_COUNTS),
  screenTimeoutSeconds: z.literal(LOCAL_SCREEN_TIMEOUT_SECONDS),
  autoRecovery: z.boolean(),
});
export type LocalComputerResources = z.infer<typeof LocalComputerResourcesSchema>;

export const DEFAULT_LOCAL_COMPUTER_RESOURCES: LocalComputerResources = {
  memoryGb: LOCAL_MEMORY_GB[0],
  cpus: LOCAL_CPU_COUNTS[1],
  screenTimeoutSeconds: LOCAL_SCREEN_TIMEOUT_SECONDS[1],
  autoRecovery: true,
};
