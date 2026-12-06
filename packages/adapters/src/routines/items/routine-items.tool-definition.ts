import type { ConnectorTool } from "@rakazo/adapter-kit";
import { ROUTINE_ITEM_BATCH_SIZE, ROUTINE_ITEM_KEY_BYTES } from "@rakazo/db";
import { z } from "zod";
import { isExactNoResponse, isPlaceholderText } from "../../runs/assembly/silent-reply.js";

export const ROUTINE_ITEMS_TOOL = "routine_items";

const itemKey = z
  .string()
  .min(1)
  .max(ROUTINE_ITEM_KEY_BYTES)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._~:/%+@#=-]*$/)
  .refine((key) => {
    if (key.includes("://")) {
      const url = URL.parse(key);
      return (
        url !== null &&
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    }
    return true;
  });

export const routineItemNotes = z
  .array(
    z.discriminatedUnion("decision", [
      z.object({ key: itemKey, decision: z.literal("skipped") }),
      z.object({
        key: itemKey,
        decision: z.literal("reported"),
        replyExcerpt: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((excerpt) => !isPlaceholderText(excerpt) && !isExactNoResponse(excerpt)),
      }),
    ]),
  )
  .min(1)
  .max(ROUTINE_ITEM_BATCH_SIZE);

export const routineItemsArgs = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("check"),
    keys: z.array(itemKey).min(1).max(ROUTINE_ITEM_BATCH_SIZE),
  }),
  z.object({ operation: z.literal("record"), items: routineItemNotes }),
]);

export const routineItemsTool: ConnectorTool = {
  name: ROUTINE_ITEMS_TOOL,
  description:
    "Check stable item IDs against this routine's last 30 days, or record decisions for this run. For each reported item, put a short, distinctive excerpt for that item in replyExcerpt and include it verbatim in your final chat reply. Use skipped for items you deliberately omit. Only a completed run saves the decisions. Use source IDs or canonical URLs without credentials, queries or fragments. Never use secrets or free text as keys.",
  inputSchema: z.toJSONSchema(routineItemsArgs, { io: "input" }),
  // Staging is local to the attempt. The winning run commit applies it with the reply.
  readOnly: true,
};
