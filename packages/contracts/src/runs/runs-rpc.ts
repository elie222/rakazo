import { oc } from "@orpc/contract";
import * as z from "zod";
import { RunStatus } from "../ids.js";
import { RunActivityChatFilterSchema, RunsListOutputSchema } from "./runs.js";

export const runsRpc = {
  runs: {
    list: oc
      .input(
        z.object({
          filter: z.enum(["active", "recent"]),
          status: RunStatus.optional(),
          chats: RunActivityChatFilterSchema.optional(),
        }),
      )
      .output(RunsListOutputSchema),
  },
};
