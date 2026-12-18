import type { ConnectorTool } from "@rakazo/adapter-kit";
import { LocationActions } from "@rakazo/contracts";
import * as z from "zod";

export const personalLocationTools: ConnectorTool[] = [
  {
    name: "get_current_location",
    description:
      "Get the owner's current location from the Mac they are chatting from, once they approve it there. Use it for what is nearby, directions from here, or local time and weather. Ask again whenever you need it, and never save it.",
    inputSchema: z.toJSONSchema(LocationActions.get_current_location, { io: "input" }),
    readOnly: true,
  },
];
