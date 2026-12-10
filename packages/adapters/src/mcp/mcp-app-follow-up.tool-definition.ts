import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const CHECK_BACK_LATER = "check_back_later";

export const checkBackLaterArgs = z.object({
  minutes: z.number().int().min(1).max(30),
  about: z.string().trim().min(1).max(300),
});

export const CHECK_BACK_LATER_ARGS_ERROR =
  "Pass minutes from 1 to 30, and about: what to check, as the app named it.";

/** Offered only in the turns an app card's action starts (see isAppCardCheckRun). */
export const checkBackLaterTool: ConnectorTool = {
  name: CHECK_BACK_LATER,
  description:
    "Check the work this app card started again later: a new turn starts in this chat after the given minutes. Use it only while that work is still running, then end your turn. In about, name what to check as the app named it, such as the job and its id.",
  inputSchema: z.toJSONSchema(checkBackLaterArgs, { io: "input" }),
};
