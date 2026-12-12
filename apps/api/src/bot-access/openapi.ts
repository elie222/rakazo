import { API_KEY_RATE_LIMIT } from "@rakazo/auth";
import {
  CreateManagedBotInputSchema,
  CreateTaskInputSchema,
  ManagedBotSchema,
  ManagedNameInputSchema,
  ManagedOrganizationSchema,
  ManagedSpaceSchema,
  PublicTaskSchema,
  TaskMessageInputSchema,
  UpdateManagedBotInputSchema,
} from "@rakazo/contracts";
import * as z from "zod";
import { ChatCompletionRequestSchema } from "./openai-compat.js";

const schema = (type: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...json } = z.toJSONSchema(type, { io });
  return json;
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const listOf = (name: string) => ({ type: "array", items: ref(name) });
const jsonList = (name: string) => ({ "application/json": { schema: listOf(name) } });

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

/** Management failures speak about roles, resources and deletions, not bots and tasks. */
function managementErrors() {
  const failure = (description: string) => ({ description, content: json("ApiError") });
  return {
    "400": failure("Invalid request"),
    "401": failure("Missing or invalid API key"),
    "403": failure("The person's role does not allow this action, or the Space is paused"),
    "404": failure("No such organization, Space or bot for this key"),
    "409": failure("A deletion or another change is in progress"),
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

const idParam = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string" },
};
const botIdParam = {
  name: "botId",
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
      description: `Hand work to your bots from scripts and other agents. An API key acts as you: it can use the bots you can use, and manage the organizations, Spaces and bots your role allows. Each key may make ${requestsPerMinute} ${requestsPerMinute === 1 ? "request" : "requests"} a minute.`,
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
  "/chat/completions": {
    post: {
      summary: "Send the last user message to a bot and return its reply",
      description:
        "`model` is a bot's id or exact name. Streams server-sent chunks when `stream` is true. The `x-rakazo-task-id` header names the task the turn runs as.",
      requestBody: {
        required: true,
        description: "The last message must be a `user` message with text: it is the one sent.",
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
      requestBody: { required: true, content: json("CreateTaskInput") },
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
      parameters: [idParam],
      responses: {
        "200": { description: "The task", content: json("Task") },
        ...errors("TaskError"),
      },
    },
  },
  "/tasks/{id}/events": {
    get: {
      summary: "Stream a task as server-sent `task` events until it settles",
      parameters: [idParam],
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
      parameters: [idParam],
      requestBody: { required: true, content: json("TaskMessageInput") },
      responses: {
        "201": { description: "The task the message went to", content: json("Task") },
        ...errors("TaskError"),
      },
    },
  },
  "/organizations": {
    get: {
      summary: "List the organizations this key's person belongs to",
      responses: {
        "200": { description: "The organizations", content: jsonList("Organization") },
        ...managementErrors(),
      },
    },
    post: {
      summary: "Create an organization; its creator becomes its owner",
      requestBody: { required: true, content: json("NameInput") },
      responses: {
        "201": { description: "The organization", content: json("Organization") },
        ...managementErrors(),
      },
    },
  },
  "/organizations/{id}": {
    get: {
      summary: "Read an organization the person belongs to",
      parameters: [idParam],
      responses: {
        "200": { description: "The organization", content: json("Organization") },
        ...managementErrors(),
      },
    },
    patch: {
      summary: "Rename an organization; its owner only",
      parameters: [idParam],
      requestBody: { required: true, content: json("NameInput") },
      responses: {
        "200": { description: "The renamed organization", content: json("NameResult") },
        ...managementErrors(),
      },
    },
    delete: {
      summary: "Delete an organization and its content; its owner only",
      parameters: [idParam],
      responses: {
        "200": { description: "The organization is gone", content: json("Ok") },
        ...managementErrors(),
      },
    },
  },
  "/organizations/{id}/spaces": {
    get: {
      summary: "List the Spaces this key's person belongs to in an organization",
      parameters: [idParam],
      responses: {
        "200": { description: "The Spaces", content: jsonList("Space") },
        ...managementErrors(),
      },
    },
    post: {
      summary: "Create a Space in an organization",
      parameters: [idParam],
      requestBody: { required: true, content: json("NameInput") },
      responses: {
        "201": { description: "The Space", content: json("Space") },
        ...managementErrors(),
      },
    },
  },
  "/spaces/{id}": {
    get: {
      summary: "Read a Space the person belongs to",
      parameters: [idParam],
      responses: {
        "200": { description: "The Space", content: json("Space") },
        ...managementErrors(),
      },
    },
    patch: {
      summary: "Rename a Space; its owner only",
      parameters: [idParam],
      requestBody: { required: true, content: json("NameInput") },
      responses: {
        "200": { description: "The renamed Space", content: json("NameResult") },
        ...managementErrors(),
      },
    },
    delete: {
      summary: "Delete a Space and its content; its owner only",
      parameters: [idParam],
      responses: {
        "200": { description: "The Space is gone", content: json("Ok") },
        ...managementErrors(),
      },
    },
  },
  "/spaces/{id}/bots": {
    get: {
      summary: "List the bots in a Space",
      parameters: [idParam],
      responses: {
        "200": { description: "The bots", content: jsonList("Bot") },
        ...managementErrors(),
      },
    },
    post: {
      summary: "Create a bot in a Space",
      parameters: [idParam],
      requestBody: { required: true, content: json("CreateBotInput") },
      responses: {
        "201": { description: "The bot", content: json("Bot") },
        ...managementErrors(),
      },
    },
  },
  "/spaces/{id}/bots/{botId}": {
    get: {
      summary: "Read a bot in a Space",
      parameters: [idParam, botIdParam],
      responses: {
        "200": { description: "The bot", content: json("Bot") },
        ...managementErrors(),
      },
    },
    patch: {
      summary: "Change a bot's general settings",
      description:
        "Any member may change a shared bot. A private bot's settings belong to its creator or a Space owner.",
      parameters: [idParam, botIdParam],
      requestBody: { required: true, content: json("UpdateBotInput") },
      responses: {
        "200": { description: "The bot", content: json("Bot") },
        ...managementErrors(),
      },
    },
    delete: {
      summary: "Delete a bot; its creator or a Space owner only",
      parameters: [idParam, botIdParam],
      responses: {
        "200": { description: "The bot is gone", content: json("Ok") },
        ...managementErrors(),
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
    ApiError: TaskErrorSchema,
    OpenAiError: OpenAiErrorSchema,
    Organization: schema(ManagedOrganizationSchema, "output"),
    Space: schema(ManagedSpaceSchema, "output"),
    Bot: schema(ManagedBotSchema, "output"),
    NameInput: schema(ManagedNameInputSchema, "input"),
    CreateBotInput: schema(CreateManagedBotInputSchema, "input"),
    UpdateBotInput: schema(UpdateManagedBotInputSchema, "input"),
    NameResult: {
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      required: ["id", "name"],
    },
    Ok: {
      type: "object",
      properties: { ok: { const: true } },
      required: ["ok"],
    },
  },
};

/** The default OpenAPI description of `/api/v1` with the standard per-key rate limit. */
export const PUBLIC_API_OPENAPI = publicApiOpenApi();
