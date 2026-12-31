import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { secretEquals } from "@rakazo/core/node/secret-equals";

export const TOOL_SERVER = "rakazo";

interface ToolManifestEntry {
  name: string;
  description: string;
  inputSchema: unknown;
}

/**
 * An MCP server over loopback HTTP that only lists Rakazo's tools to the CLI. It never runs one:
 * the CLI runs in `dontAsk` mode with nothing allowed and stops after one turn, so a tool call
 * comes back to Rakazo, which runs it with its own approvals. It serves from this process because
 * the desktop app cannot start Node for a stdio server.
 */
export async function startToolInventory(tools: ToolManifestEntry[]) {
  const token = randomBytes(32).toString("hex");
  const server = createServer(async (request, response) => {
    if (!secretEquals(request.headers.authorization, `Bearer ${token}`)) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    let message: { id?: unknown; method?: unknown; params?: { protocolVersion?: unknown } };
    try {
      message = JSON.parse(body);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (message === null || typeof message !== "object" || message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer(message, tools) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    config: {
      type: "http",
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { Authorization: `Bearer ${token}` },
    },
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function answer(
  { method, params }: { method?: unknown; params?: { protocolVersion?: unknown } },
  tools: ToolManifestEntry[],
) {
  if (method === "initialize")
    return {
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: TOOL_SERVER, version: "1" },
      },
    };
  if (method === "tools/list") return { result: { tools } };
  if (method === "tools/call")
    return {
      result: {
        isError: true,
        content: [{ type: "text", text: "Rakazo runs its tools itself." }],
      },
    };
  if (method === "ping") return { result: {} };
  return { error: { code: -32601, message: "Method not found" } };
}
