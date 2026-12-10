import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const CHECK_BACK_LATER = "check_back_later";

export const checkBackLaterArgs = z.object({ minutes: z.number().int().min(1).max(30) });

export const CHECK_BACK_LATER_ARGS_ERROR = "Pass minutes from 1 to 30.";

/** Offered only in the turns an app card's action starts (see isAppCardCheckRun). */
export const checkBackLaterTool: ConnectorTool = {
  name: CHECK_BACK_LATER,
  description:
    "Check the work this app card started again later: a new turn starts in this chat after the given minutes. Use it only while that work is still running, then end your turn.",
  inputSchema: z.toJSONSchema(checkBackLaterArgs, { io: "input" }),
};
