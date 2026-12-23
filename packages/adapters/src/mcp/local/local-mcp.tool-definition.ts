import type { ConnectorTool } from "@rakazo/adapter-kit";

export const IMPORT_LOCAL_MCP_TOOL = "import_local_mcp";

export const importLocalMcpTool: ConnectorTool = {
  name: IMPORT_LOCAL_MCP_TOOL,
  description:
    "Connect MCP servers already configured on the user's own computer, such as in a workspace .mcp.json. Opens the desktop app there, where the user picks the config and approves each server's exact command; you cannot choose either. Use when the user asks for one, or when one's config changed. Afterwards find its tools with find_tool.",
  inputSchema: {
    type: "object",
    properties: {
      computerId: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        description: "Id from user_computer_list. Omit to use the bound computer.",
      },
    },
  },
};
