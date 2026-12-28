import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const READ_USAGE = "read_usage";

export const readUsageArgs = z.object({
  days: z.number().int().min(1).max(30).default(7),
  bot_id: z.string().trim().min(1).max(128).optional().describe("Another bot in this Space"),
});

export const READ_USAGE_ARGS_ERROR = "Pass days from 1 to 30 and an optional bot_id.";
export const READ_USAGE_OUTSIDE_ERROR = "Usage is available only in a conversation with the owner.";

export const readUsageTool: ConnectorTool = {
  name: READ_USAGE,
  description:
    "Read the user's own model usage and routine runs, to say what is using the most and where it is wasted: totals, each day, top models and bots, and each routine's runs, failures and slowest run. Defaults to this bot and the last 7 days. A null cost is unknown, not zero; a partial figure is a lower bound. plan_limits is each subscription's allowance now, across all bots: percent used and reset time for the session (Claude's 5 hours) and the week; current false means an older reading, from read_at. Read-only: it changes nothing.",
  inputSchema: z.toJSONSchema(readUsageArgs, { io: "input" }),
  readOnly: true,
};
