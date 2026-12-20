import { taskCallbackRootKey } from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import { mcpOAuthConfig } from "@rakazo/auth/mcp-oauth-config";
import type { PublicTask } from "@rakazo/contracts";
import {
  BOT_MCP_PATH,
  ChatHistoryQuerySchema,
  CreateTaskInputSchema,
  TaskMessageInputSchema,
  taskSettled,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import type * as z from "zod";
import { noStore } from "../http/no-store.js";
import { requestBodyLimit } from "../http/request-body-limit.js";
import type { BotAccess, BotAccessDeps, KeyCaller } from "./bot-access.js";
import { createBotAccess, publicApiFailure } from "./bot-access.js";
import { mountMcpOAuthMetadata, mountMcpRoute } from "./mcp-route.js";
import {
  ChatCompletionRequestSchema,
  chatCompletion,
  chatCompletionChunk,
  finishReason,
  latestUserText,
  modelList,
  openAiError,
  taskAnswer,
  unsentText,
} from "./openai-compat.js";
import { PUBLIC_API_OPENAPI, publicApiOpenApi } from "./openapi.js";

/** Messages are text; this bounds a body before it is parsed. */
const MAX_PUBLIC_API_BODY_BYTES = 1024 * 1024;

const NON_STREAMING_WAIT_MS = 15 * 60_000;

type Answer = { status: number; body: unknown; retryAfterSeconds?: number };

async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await c.req.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) throw new ClientError("BAD_REQUEST", "Send a JSON body");
    throw error;
  });
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ClientError(
      "BAD_REQUEST",
      issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid",
    );
  }
  return parsed.data;
}

/** Runs a handler for the key's person, answering a refusal in the surface's own error shape. */
function withCaller(
  access: BotAccess,
  errorBody: (status: number, message: string) => unknown,
  handler: (c: Context, caller: KeyCaller) => Promise<Response>,
) {
  return async (c: Context) => {
    let answer: Answer;
    try {
      const response = await handler(c, await access.authenticate(c.req.raw.headers));
      response.headers.set("cache-control", "private, no-store");
      return response;
    } catch (error) {
      const failure = publicApiFailure(error);
      if (!failure) throw error;
      answer = {
        status: failure.status,
        body: errorBody(failure.status, failure.message),
        retryAfterSeconds: failure.retryAfterSeconds,
      };
    }
    return c.json(answer.body, answer.status as 400, {
      "cache-control": "private, no-store",
      ...(answer.status === 401 ? { "www-authenticate": 'Bearer realm="rakazo"' } : {}),
      ...(answer.retryAfterSeconds ? { "retry-after": String(answer.retryAfterSeconds) } : {}),
    });
  };
}

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  connection: "keep-alive",
} as const;

/**
 * Writes server-sent events from `produce`. The run goes on when the client leaves; only the
 * stream stops, and a failure after the headers are sent ends it with an error event.
 */
function eventStream(
  request: AbortSignal,
  produce: (
    signal: AbortSignal,
    send: (data: unknown, event?: string) => void,
    ping: () => void,
    done: () => void,
  ) => Promise<void>,
  onFailure: (
    send: (data: unknown, event?: string) => void,
    failure: { status: number; message: string },
  ) => void,
  extraHeaders: Record<string, string> = {},
): Response {
  const encoder = new TextEncoder();
  // Ends the producer when the request goes or the reader cancels the body, whichever is first.
  const reader = new AbortController();
  const signal = AbortSignal.any([request, reader.signal]);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (text: string) => {
        if (!signal.aborted) controller.enqueue(encoder.encode(text));
      };
      const send = (data: unknown, event?: string) =>
        write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
      try {
        await produce(
          signal,
          send,
          () => write(": keep-alive\n\n"),
          () => write("data: [DONE]\n\n"),
        );
      } catch (error) {
        if (!signal.aborted) {
          const failure = publicApiFailure(error);
          if (!failure) getLogger().error("public API stream failed", error);
          onFailure(send, failure ?? { status: 500, message: "The stream stopped" });
        }
      } finally {
        if (!signal.aborted) controller.close();
      }
    },
    cancel() {
      reader.abort();
    },
  });
  return new Response(body, { headers: { ...SSE_HEADERS, ...extraHeaders } });
}

const pathParam = (c: Context, name: string) => c.req.param(name) ?? "";

const taskIdParam = (c: Context) => pathParam(c, "id");

const taskError = (status: number, message: string) => ({ error: { message, status } });

function readQuery<T>(c: Context, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ClientError(
      "BAD_REQUEST",
      issue ? `${issue.path.join(".") || "query"}: ${issue.message}` : "Invalid query",
    );
  }
  return parsed.data;
}

/**
 * `/api/v1`: the OpenAI-compatible chat endpoint and the task API, for scripts and other agents
 * holding one of the person's API keys.
 */
export function mountPublicApiRoutes(
  app: Hono,
  access: BotAccess,
  apiKeyRequestsPerMinute?: number,
) {
  const openapi =
    apiKeyRequestsPerMinute === undefined
      ? PUBLIC_API_OPENAPI
      : publicApiOpenApi(apiKeyRequestsPerMinute);
  app.get("/api/v1/openapi.json", (c) =>
    c.json(openapi, 200, { "cache-control": "public, max-age=300" }),
  );

  app.use("/api/v1/models", noStore);
  for (const path of ["/api/v1/chat/*", "/api/v1/tasks", "/api/v1/tasks/*"])
    app.use(path, noStore, requestBodyLimit(MAX_PUBLIC_API_BODY_BYTES));

  app.get(
    "/api/v1/models",
    withCaller(access, openAiError, async (c, caller) =>
      c.json(modelList(await access.listBots(caller))),
    ),
  );

  app.get(
    "/api/v1/spaces/:id/bots/:botId/messages",
    withCaller(access, taskError, async (c, caller) => {
      const query = readQuery(c, ChatHistoryQuerySchema);
      return c.json(
        await access.listBotMessages(caller, pathParam(c, "id"), pathParam(c, "botId"), query),
        200,
        { "cache-control": "private, no-store" },
      );
    }),
  );

  app.post(
    "/api/v1/chat/completions",
    withCaller(access, openAiError, async (c, caller) => {
      const request = await readJson(c, ChatCompletionRequestSchema);
      const text = latestUserText(request.messages);
      access.assertCanFollow(caller);
      const started = await access.createTask(caller, { bot: request.model, text });
      const created = Math.floor(Date.now() / 1000);
      const headers = { "x-rakazo-task-id": started.task.id };
      if (!request.stream) {
        // Past this, the answer so far is returned; the task goes on and the chat shows the rest.
        const task = await access.waitForTask(
          caller,
          started,
          NON_STREAMING_WAIT_MS,
          c.req.raw.signal,
        );
        // A turn that ended badly is an error even when it said something first.
        if (task.status === "failed" || task.status === "cancelled")
          return c.json(openAiError(502, task.error ?? "The bot stopped"), 502, headers);
        return c.json(
          chatCompletion(task, request.model, created, started.earlierOutput),
          200,
          headers,
        );
      }
      return eventStream(
        c.req.raw.signal,
        async (signal, send, ping, done) => {
          send(chatCompletionChunk(started.task, request.model, created, { role: "assistant" }));
          let sent = "";
          let last: PublicTask = started.task;
          for await (const task of access.followTask(caller, started, signal)) {
            if (!task) {
              ping();
              continue;
            }
            last = task;
            const answer = taskAnswer(task, started.earlierOutput);
            const content = unsentText(sent, answer);
            // Later text is compared with the current answer, whatever was sent before.
            sent = answer;
            if (content) send(chatCompletionChunk(task, request.model, created, { content }));
          }
          if (last.status === "failed" || last.status === "cancelled")
            send(openAiError(502, last.error ?? "The bot stopped"));
          else send(chatCompletionChunk(last, request.model, created, {}, finishReason(last)));
          done();
        },
        (send, failure) => send(openAiError(failure.status, failure.message)),
        headers,
      );
    }),
  );

  app.post(
    "/api/v1/tasks",
    withCaller(access, taskError, async (c, caller) => {
      const input = await readJson(c, CreateTaskInputSchema);
      const started = await access.createTask(caller, {
        bot: input.bot,
        text: input.input,
        callbackUrl: input.callback_url,
      });
      return c.json(
        {
          ...started.task,
          ...(started.callbackSecret ? { callback_secret: started.callbackSecret } : {}),
        },
        201,
      );
    }),
  );

  app.get(
    "/api/v1/tasks/:id",
    withCaller(access, taskError, async (c, caller) =>
      c.json((await access.getTask(caller, taskIdParam(c))).task),
    ),
  );

  // The task each time it changes, as `task` events, until it settles.
  app.get(
    "/api/v1/tasks/:id/events",
    withCaller(access, taskError, async (c, caller) => {
      const started = await access.getTask(caller, taskIdParam(c));
      if (!taskSettled(started.task.status)) access.assertCanFollow(caller);
      return eventStream(
        c.req.raw.signal,
        async (signal, send, ping) => {
          for await (const task of access.followTask(caller, started, signal)) {
            if (task) send(task, "task");
            else ping();
          }
        },
        (send, failure) => send(taskError(failure.status, failure.message), "error"),
      );
    }),
  );

  app.post(
    "/api/v1/tasks/:id/messages",
    withCaller(access, taskError, async (c, caller) => {
      const input = await readJson(c, TaskMessageInputSchema);
      return c.json((await access.sendToTask(caller, taskIdParam(c), input.input)).task, 201);
    }),
  );
}

export async function prepareMcpAuthorization(
  {
    webOrigin,
    authUrl,
    apiKeyRequestsPerMinute,
  }: { webOrigin: string; authUrl: string; apiKeyRequestsPerMinute?: number },
  prisma: PrismaClient,
) {
  const config = mcpOAuthConfig(webOrigin, authUrl);
  if (!config) return undefined;
  const { mcpOAuthAccess, mcpOAuthPlugins } = await import("@rakazo/auth/mcp-oauth");
  return {
    plugins: mcpOAuthPlugins(config, prisma),
    access: (auth: Auth) => mcpOAuthAccess(auth, prisma, config, apiKeyRequestsPerMinute),
  };
}

/** The public API and MCP server for accessing a person's bots. */
export async function mountBotAccess(
  app: Hono,
  deps: Omit<BotAccessDeps, "taskCallbackRootKey" | "auth"> & {
    encryptionKey: string;
    env?: { apiKeyRequestsPerMinute?: number };
    auth: Auth;
  },
  oauth: Awaited<ReturnType<typeof prepareMcpAuthorization>>,
) {
  await deps.auth.syncApiKeyRateLimit();
  const { encryptionKey, env, ...rest } = deps;
  const access = createBotAccess({
    ...rest,
    taskCallbackRootKey: taskCallbackRootKey(encryptionKey),
  });
  mountPublicApiRoutes(app, access, env?.apiKeyRequestsPerMinute);
  mountMcpOAuthMetadata(app, oauth && deps.auth.handler);
  app.use(BOT_MCP_PATH, noStore);
  mountMcpRoute(app, access, oauth?.access(deps.auth));
}
