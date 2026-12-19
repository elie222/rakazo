import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { API_KEY_PREFIX } from "@rakazo/auth";
import type { McpOAuthAccess } from "@rakazo/auth/mcp-oauth";
import type { PublicTask } from "@rakazo/contracts";
import {
  BOT_MCP_ISSUER_METADATA_PATH,
  BOT_MCP_PATH,
  BOT_MCP_RESOURCE_METADATA_PATH,
} from "@rakazo/contracts";
import { runAsSystem } from "@rakazo/db";
import type { Context, Hono } from "hono";
import { withAuthLibraryFailures } from "../auth/auth-library-failures.js";
import { noStore } from "../http/no-store.js";
import { requestBodyLimit } from "../http/request-body-limit.js";
import type { BotAccess, BotCaller } from "./bot-access.js";
import { presentedApiKey, publicApiFailure } from "./bot-access.js";
import { BOT_ACCESS_TOOLS, DEFAULT_TOOL_WAIT_SECONDS } from "./bot-access.tool-definition.js";

const MAX_MCP_BODY_BYTES = 1024 * 1024;

export function mountMcpOAuthMetadata(app: Hono, handler?: (req: Request) => Promise<Response>) {
  for (const path of [
    BOT_MCP_ISSUER_METADATA_PATH,
    BOT_MCP_RESOURCE_METADATA_PATH,
    `${BOT_MCP_RESOURCE_METADATA_PATH}${BOT_MCP_PATH}`,
  ]) {
    app.get(path, (c) =>
      handler
        ? runAsSystem("MCP authorization discovery", () =>
            withAuthLibraryFailures(() => handler(c.req.raw)),
          )
        : c.notFound(),
    );
  }
}

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function result(value: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

/** A refusal the agent can act on is a tool error; anything else propagates as a server error. */
async function answer(run: () => Promise<Record<string, unknown>>): Promise<ToolResult> {
  try {
    return result(await run());
  } catch (error) {
    const failure = publicApiFailure(error);
    if (!failure) throw error;
    return { content: [{ type: "text", text: failure.message }], isError: true };
  }
}

/** Builds a server for one request: the protocol keeps no session, so any instance answers. */
function mcpServer(access: BotAccess, caller: BotCaller, signal: AbortSignal) {
  const server = new McpServer({ name: "rakazo", version: "1.0.0" });
  const wait = (
    started: Parameters<BotAccess["waitForTask"]>[1],
    seconds = DEFAULT_TOOL_WAIT_SECONDS,
  ): Promise<PublicTask> => access.waitForTask(caller, started, seconds * 1000, signal);
  server.registerTool("list_bots", BOT_ACCESS_TOOLS.list_bots, () =>
    answer(async () => ({
      bots: (await access.listBots(caller)).map(({ id, name, space, avatar }) => ({
        id,
        name,
        space,
        avatar,
      })),
    })),
  );
  server.registerTool("create_task", BOT_ACCESS_TOOLS.create_task, (input) =>
    answer(async () => {
      if (input.wait_seconds !== 0) access.assertCanFollow(caller);
      const started = await access.createTask(caller, { bot: input.bot, text: input.message });
      return await wait(started, input.wait_seconds);
    }),
  );
  server.registerTool("get_task", BOT_ACCESS_TOOLS.get_task, (input) =>
    answer(async () => await wait(await access.getTask(caller, input.task_id), input.wait_seconds)),
  );
  server.registerTool("send_task_message", BOT_ACCESS_TOOLS.send_task_message, (input) =>
    answer(async () => {
      if (input.wait_seconds !== 0) access.assertCanFollow(caller);
      return wait(
        await access.sendToTask(caller, input.task_id, input.message),
        input.wait_seconds,
      );
    }),
  );
  return server;
}

/**
 * A Streamable HTTP MCP server for signed-in clients and clients using a person's API key.
 * Every request stands alone, answered with JSON.
 */
export function mountMcpRoute(app: Hono, access: BotAccess, oauth?: McpOAuthAccess) {
  async function authenticate(c: Context): Promise<BotCaller | Response> {
    let caller: BotCaller;
    const headers = c.req.raw.headers;
    const key = presentedApiKey(headers);
    const useOAuth =
      oauth &&
      !key?.startsWith(API_KEY_PREFIX) &&
      (headers.has("authorization") || !headers.has("x-api-key"));
    try {
      caller = useOAuth ? await oauth.authenticate(c.req.raw) : await access.authenticate(headers);
    } catch (error) {
      const challenge = useOAuth ? oauth.challenge(c.req.raw, error) : undefined;
      if (challenge) {
        return c.json(
          { jsonrpc: "2.0", error: { code: -32001, message: challenge.message }, id: null },
          challenge.statusCode as 401 | 403,
          Object.fromEntries(new Headers(challenge.headers)),
        );
      }
      const failure = publicApiFailure(error);
      if (!failure) throw error;
      return c.json(
        { jsonrpc: "2.0", error: { code: -32001, message: failure.message }, id: null },
        failure.status as 401,
        {
          ...(failure.status === 401 ? { "www-authenticate": 'Bearer realm="rakazo"' } : {}),
          ...(failure.retryAfterSeconds
            ? { "retry-after": String(failure.retryAfterSeconds) }
            : {}),
        },
      );
    }
    if (c.req.path === BOT_MCP_PATH && c.req.method !== "POST")
      return c.json(
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null },
        405,
        { allow: "POST" },
      );
    if (oauth && "clientId" in caller) {
      const retryAfter = await oauth.requestRetryAfter(caller);
      if (retryAfter)
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Too many requests for this MCP client" },
            id: null,
          },
          429,
          { "retry-after": String(retryAfter) },
        );
    }
    return caller;
  }

  app.get(`${BOT_MCP_PATH}/avatars/:spaceId/:botId`, noStore, async (c) => {
    const caller = await authenticate(c);
    if (caller instanceof Response) return caller;
    return access.avatar(caller, c.req.param("spaceId"), c.req.param("botId"));
  });

  app.use(BOT_MCP_PATH, requestBodyLimit(MAX_MCP_BODY_BYTES));
  app.all(BOT_MCP_PATH, async (c) => {
    const caller = await authenticate(c);
    if (caller instanceof Response) return caller;
    const server = mcpServer(access, caller, c.req.raw.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });
}
