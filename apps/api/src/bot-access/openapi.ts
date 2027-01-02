import { API_KEY_RATE_LIMIT } from "@rakazo/auth";
import { CreateTaskInputSchema, PublicTaskSchema, TaskMessageInputSchema } from "@rakazo/contracts";
import * as z from "zod";
import { ChatCompletionRequestSchema } from "./openai-compat.js";

const schema = (type: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...json } = z.toJSONSchema(type, { io });
  return json;
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });

const TaskErrorSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: { message: { type: "string" }, status: { type: "integer" } },
      required: ["message", "status"],
    },
  },
  required: ["error"],
};

const OpenAiErrorSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        message: { type: "string" },
        type: { type: "string" },
        param: { type: "null" },
        code: { type: "null" },
      },
      required: ["message", "type"],
    },
  },
  required: ["error"],
};

function errors(errorSchema: string) {
  const failure = (description: string) => ({ description, content: json(errorSchema) });
  return {
    "400": failure("Invalid request"),
    "401": failure("Missing or invalid API key"),
    "403": failure("The bot's Space is paused"),
    "404": failure("No such bot or task for this key"),
    "409": failure(
      "The bot is busy with someone else's request; the message is already in its chat",
    ),
    "429": {
      ...failure("Too many requests for this key"),
      headers: {
        "Retry-After": {
          description: "Seconds to wait before retrying",
          schema: { type: "integer" },
        },
      },
    },
  };
}

const taskId = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string" },
};

/** The OpenAPI description of `/api/v1`. The relative server resolves against wherever it is served. */
export function publicApiOpenApi(requestsPerMinute: number = API_KEY_RATE_LIMIT.maxRequests) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Rakazo API",
      version: "1",
      description: `Hand work to your bots from scripts and other agents. An API key acts as you: it can use the bots you can use. Each key may make ${requestsPerMinute} ${requestsPerMinute === 1 ? "request" : "requests"} a minute.`,
    },
    externalDocs: { url: "https://rakazo.com/docs/bot-api/" },
    servers: [{ url: "/api/v1" }],
    security: [{ bearerAuth: [] }],
    paths: PUBLIC_API_PATHS,
    components: PUBLIC_API_COMPONENTS,
  };
}

const PUBLIC_API_PATHS = {
  "/models": {
    get: {
      summary: "List the bots this key can use, as OpenAI models",
      responses: {
        "200": { description: "The bots", content: json("ModelList") },
        ...errors("OpenAiError"),
      },
    },
  },
  "/bot-avatars/{spaceId}/{botId}": {
    get: {
      summary: "Fetch the current thumbnail of a listed bot",
      parameters: ["spaceId", "botId"].map((name) => ({
        name,
        in: "path",
        required: true,
        schema: { type: "string" },
      })),
      responses: {
        "200": { description: "The bot's avatar", content: { "image/png": {}, "image/jpeg": {} } },
        "401": errors("OpenAiError")["401"],
        "404": { description: "Bot or image unavailable" },
        "429": errors("OpenAiError")["429"],
      },
    },
  },
  "/chat/completions": {
    post: {
      summary: "Send the last user message to a bot and return its reply",
      description:
        "`model` is a bot's id or exact name. Streams server-sent chunks when `stream` is true. The `x-rakazo-task-id` header names the task the turn runs as.",
      requestBody: {
        required: true,
        description:
          "The last message must be a `user` message with text, images or both: it is the one sent. Up to 4 `image_url` parts take a base64 data URL or a public HTTPS address of a JPEG, PNG, WebP or GIF.",
        content: json("ChatCompletionRequest"),
      },
      responses: {
        "200": {
          description: "The bot's reply",
          headers: { "x-rakazo-task-id": { schema: { type: "string" } } },
          content: {
            "application/json": { schema: ref("ChatCompletion") },
            "text/event-stream": { schema: { type: "string" } },
          },
        },
        "502": { description: "The turn failed", content: json("OpenAiError") },
        ...errors("OpenAiError"),
      },
    },
  },
  "/tasks": {
    post: {
      summary: "Start a task",
      requestBody: {
        required: true,
        description:
          "`images` takes base64 data URLs or public HTTPS addresses of JPEG, PNG, WebP or GIF images.",
        content: json("CreateTaskInput"),
      },
      responses: {
        "201": {
          description: "The task. `callback_secret` is returned once, when `callback_url` is set.",
          content: {
            "application/json": {
              schema: ref("CreatedTask"),
            },
          },
        },
        ...errors("TaskError"),
      },
    },
  },
  "/tasks/{id}": {
    get: {
      summary: "Read a task",
      parameters: [taskId],
      responses: {
        "200": { description: "The task", content: json("Task") },
        ...errors("TaskError"),
      },
    },
  },
  "/tasks/{id}/events": {
    get: {
      summary: "Stream a task as server-sent `task` events until it settles",
      parameters: [taskId],
      responses: {
        "200": {
          description: "Each `task` event's data is the task as JSON",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        ...errors("TaskError"),
      },
    },
  },
  "/tasks/{id}/messages": {
    post: {
      summary: "Send a follow-up, such as an answer to the bot's question",
      description: "A follow-up to a task that has ended starts a new task, which is returned.",
      parameters: [taskId],
      requestBody: { required: true, content: json("TaskMessageInput") },
      responses: {
        "201": { description: "The task the message went to", content: json("Task") },
        ...errors("TaskError"),
      },
    },
  },
};

const PUBLIC_API_COMPONENTS = {
  securitySchemes: {
    bearerAuth: {
      type: "http",
      scheme: "bearer",
      description: "An API key from Settings, under API keys.",
    },
  },
  schemas: {
    Task: schema(PublicTaskSchema, "output"),
    CreatedTask: schema(
      PublicTaskSchema.extend({ callback_secret: z.string().optional() }),
      "output",
    ),
    CreateTaskInput: schema(CreateTaskInputSchema, "input"),
    TaskMessageInput: schema(TaskMessageInputSchema, "input"),
    ChatCompletionRequest: schema(ChatCompletionRequestSchema, "input"),
    ModelList: {
      type: "object",
      properties: {
        object: { const: "list" },
        data: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              object: { const: "model" },
              owned_by: { type: "string", description: "The bot's Space" },
              name: { type: "string" },
              avatar: {
                type: "string",
                format: "uri-reference",
                description: "Origin-relative image path. Fetch with the same API key.",
              },
            },
            required: ["id", "object", "name"],
          },
        },
      },
      required: ["object", "data"],
    },
    ChatCompletion: {
      type: "object",
      properties: {
        id: { type: "string" },
        object: { const: "chat.completion" },
        created: { type: "integer" },
        model: { type: "string" },
        choices: {
          type: "array",
          items: {
            type: "object",
            properties: {
              index: { type: "integer" },
              message: {
                type: "object",
                properties: {
                  role: { const: "assistant" },
                  content: { type: "string" },
                  refusal: { type: "null" },
                },
                required: ["role", "content"],
              },
              finish_reason: {
                enum: ["stop", "length"],
                description: "`length` when the bot was still working as the wait ran out",
              },
            },
            required: ["index", "message", "finish_reason"],
          },
        },
      },
      required: ["id", "object", "created", "model", "choices"],
    },
    TaskError: TaskErrorSchema,
    OpenAiError: OpenAiErrorSchema,
  },
};

/** The default OpenAPI description of `/api/v1` with the standard per-key rate limit. */
export const PUBLIC_API_OPENAPI = publicApiOpenApi();
