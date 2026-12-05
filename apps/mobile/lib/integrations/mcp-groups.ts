import type { McpServerGroup } from "@rakazo/contracts";
import { rpc } from "../api/api";
import type { SaveSend } from "../query/query";

/** Groups the deployment owner configured; a server without any, or a failed request, has none. */
export function listMcpGroups(): Promise<McpServerGroup[]> {
  return rpc("mcp/groups/list").catch((): McpServerGroup[] => []);
}

/** Disconnects every app of a group, ending its shared sign-in. */
export async function disconnectMcpGroup(groupId: string, send: SaveSend = rpc): Promise<void> {
  await send("mcp/groups/disconnect", { groupId });
}
