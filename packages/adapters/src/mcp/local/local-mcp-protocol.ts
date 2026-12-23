import { z } from "zod";

/** Sent when the desktop connects, so a server never waits on a release that cannot answer. */
export const LOCAL_MCP_HEADER = "x-rakazo-device-local-mcp";
export const LOCAL_MCP_MAX_SERVERS = 50;
export const LOCAL_MCP_MAX_TOOLS = 200;
/** Every server at its limit still fits the one message that lists them all. */
export const LOCAL_MCP_MAX_TOOL_LIST_BYTES = 200 * 1024;
export const LOCAL_MCP_MAX_RESULT_BYTES = 4 * 1024 * 1024;

const id = z.string().min(1).max(128);

/** Where a session belongs. The computer adds the account and server it is paired with. */
const localMcpScope = z.object({ spaceId: id, threadId: id });

/** Names a server by the id its computer issued. No request carries a path, command or variable. */
const localMcpOperation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list") }).strict(),
  z.object({ kind: z.literal("import") }).strict(),
  z
    .object({
      kind: z.literal("call"),
      serverId: z.string().regex(/^[a-f0-9]{16}$/),
      tool: z.string().min(1).max(200),
      args: z.record(z.string(), z.unknown()),
    })
    .strict(),
]);

export const localMcpRequestFields = {
  method: z.literal("localMcp"),
  scope: localMcpScope,
  operation: localMcpOperation,
};

export type LocalMcpScope = z.infer<typeof localMcpScope> & { botId: string };
export type LocalMcpOperation = z.infer<typeof localMcpOperation>;

export const localMcpTool = z.object({
  name: z.string().min(1).max(200),
  description: z.string().optional(),
  inputSchema: z.object({ type: z.literal("object") }).catchall(z.unknown()),
  annotations: z
    .object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() })
    .optional(),
});
export type LocalMcpTool = z.infer<typeof localMcpTool>;

export const localMcpServer = z.object({
  id: z.string().regex(/^[a-f0-9]{16}$/),
  name: z.string().min(1).max(100),
  tools: z.array(localMcpTool).max(LOCAL_MCP_MAX_TOOLS),
});
export type LocalMcpServer = z.infer<typeof localMcpServer>;

export const localMcpList = z.object({
  servers: z.array(localMcpServer).max(LOCAL_MCP_MAX_SERVERS),
});

export const localMcpImport = z.object({
  status: z.enum(["connected", "cancelled", "nothing_to_import"]),
  connected: z.array(z.string().max(100)).max(LOCAL_MCP_MAX_SERVERS),
  notConnected: z
    .array(z.object({ name: z.string().max(100), reason: z.string().max(300) }))
    .max(LOCAL_MCP_MAX_SERVERS),
});
export type LocalMcpImport = z.infer<typeof localMcpImport>;

export const localMcpCallResult = z.object({
  content: z.array(z.unknown()),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});
export type LocalMcpCallResult = z.infer<typeof localMcpCallResult>;

/** A failure whose message is written for the bot and names nothing private on the computer. */
export class LocalMcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalMcpError";
  }
}
