import { z } from "zod";

export const memorySubmission = z.object({
  runId: z.string().min(1),
  messageIds: z.array(z.string().min(1)).optional(),
  target: z.object({
    connectionIdentity: z.string().min(1),
    generation: z.number().int().min(0),
    scope: z.enum(["isolated", "shared"]),
    storage: z.enum(["turn", "session"]).optional(),
  }),
});

export const memoryCheck = z.object({
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  botId: z.string().min(1),
  connectionIdentity: z.string().min(1),
  id: z.uuid(),
});

export const memoryPurge = z.object({
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1),
  generations: z.array(z.number().int().min(0)).min(1),
  connectionIdentity: z.string().min(1),
  recheck: z.literal(true).optional(),
});
