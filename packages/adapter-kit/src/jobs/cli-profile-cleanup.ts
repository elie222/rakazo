import { z } from "zod";

export const cliProfileCleanupPayload = z.union([
  z.object({
    provider: z.string().min(1),
    userId: z.string().min(1),
    profileId: z.string().uuid(),
  }),
  z.strictObject({ deletedUserId: z.string().min(1) }),
]);
