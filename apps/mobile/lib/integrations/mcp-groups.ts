import type { McpServerGroup } from "@rakazo/contracts";
import { rpc } from "../api/api";
import type { SaveSend } from "../query/query";
import { mcpGroupsRouteMissing } from "./mcp-group-route.js";

/** Groups the deployment owner configured. A server without the route has none. */
export async function listMcpGroups(): Promise<McpServerGroup[]> {
  try {
    return await rpc("mcp/groups/list");
  } catch (error) {
    if (mcpGroupsRouteMissing(error)) return [];
    throw error;
  }
}

/** Disconnects every app of a group, ending its shared sign-in. */
export async function disconnectMcpGroup(groupId: string, send: SaveSend = rpc): Promise<void> {
  await send("mcp/groups/disconnect", { groupId });
}
