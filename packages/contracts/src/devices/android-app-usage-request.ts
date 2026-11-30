import * as z from "zod";

/** The semantic operation. The paired target is bound separately before approval. */
export const AndroidAppUsageTodayRequest = z.strictObject({
  action: z.literal("android.app_usage.today"),
  version: z.literal(1),
  input: z.strictObject({
    packageName: z
      .string()
      .max(255)
      .regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/),
  }),
});
export type AndroidAppUsageTodayRequest = z.infer<typeof AndroidAppUsageTodayRequest>;
