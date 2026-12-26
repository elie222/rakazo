import { ConnectionSetupError } from "@rakazo/contracts";
import { cancelResponseBody, MCP_SOURCE_PRESETS } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { z } from "zod";
import type { RemoteTransportDependencies, RemoteUrlPolicy } from "../mcp/remote-mcp.js";
import { assertSafeRemoteUrl, createSafeRemoteFetch } from "../mcp/remote-mcp.js";
import type { AuthSchema } from "./connector-http.js";
import { applyCredential, requireCredential } from "./connector-http.js";
import { combineSignals } from "./connector-safety.js";
import { checkConnectorSource } from "./connector-source.js";

type ApiSourceOperation = {
  id: string;
  name?: string;
  description: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  queryParameters: string[];
  headerParameters: string[];
};

type ApiSourcePreset = {
  id: string;
  baseUrl: string;
  auth: z.infer<typeof AuthSchema>;
  verifyPath: string;
  operations: ApiSourceOperation[];
};

const POSTIZ_API_OPERATIONS: ApiSourceOperation[] = [
  {
    id: "isConnected",
    description: "Check whether the Postiz API key is valid and connected.",
    method: "GET",
    path: "/is-connected",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "getMe",
    description: "Get the connected Postiz workspace account details.",
    method: "GET",
    path: "/me",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "listIntegrations",
    description:
      "List all connected social media channels (integrations), optionally filtered by group.",
    method: "GET",
    path: "/integrations",
    inputSchema: {
      type: "object",
      properties: {
        group: { type: "string", description: "Optional customer group ID to filter channels." },
      },
    },
    readOnly: true,
    queryParameters: ["group"],
    headerParameters: [],
  },
  {
    id: "listGroups",
    description: "List all customer groups in the Postiz workspace.",
    method: "GET",
    path: "/groups",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "getIntegrationSettings",
    description:
      "Get posting rules, maximum content length, platform settings schema, and available provider tools for a connected channel.",
    method: "GET",
    path: "/integration-settings/{id}",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Connected channel (integration) ID." },
      },
      required: ["id"],
    },
    readOnly: true,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "triggerIntegrationTool",
    description: "Run a provider-specific helper tool on a connected channel.",
    method: "POST",
    path: "/integration-trigger/{id}",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Connected channel (integration) ID." },
        methodName: {
          type: "string",
          description: "Tool method name returned by getIntegrationSettings.",
        },
        data: {
          type: "object",
          description: "Key-value parameters for the provider tool.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["id", "methodName"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "createConnectLink",
    description: "Create a temporary Postiz link to connect a new social media channel.",
    method: "POST",
    path: "/integrations/connect",
    inputSchema: {
      type: "object",
      properties: {
        integration: {
          type: "string",
          description: "Platform identifier such as x, linkedin, facebook, instagram, or youtube.",
        },
        redirectUrl: {
          type: "string",
          description: "Optional http/https URL to redirect to after connecting.",
        },
        allowMultiple: {
          type: "boolean",
          description: "Allow choosing multiple pages or accounts where supported.",
        },
      },
      required: ["integration"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "findSlot",
    description: "Find the next available posting time slot for a connected channel.",
    method: "GET",
    path: "/find-slot/{id}",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Connected channel (integration) ID." },
      },
      required: ["id"],
    },
    readOnly: true,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "listPosts",
    description: "List posts scheduled or published between two ISO dates.",
    method: "GET",
    path: "/posts",
    inputSchema: {
      type: "object",
      properties: {
        startDate: { type: "string", description: "Range start in ISO 8601 format." },
        endDate: { type: "string", description: "Range end in ISO 8601 format." },
        customer: { type: "string", description: "Optional customer group ID." },
        page: {
          type: "integer",
          description: "Optional 1-based page number (100 posts per page).",
        },
        includeAttachments: {
          type: "boolean",
          description: "Include media attachments on returned posts.",
        },
      },
      required: ["startDate", "endDate"],
    },
    readOnly: true,
    queryParameters: ["startDate", "endDate", "customer", "page", "includeAttachments"],
    headerParameters: [],
  },
  {
    id: "createPost",
    description:
      "Create, draft, schedule, or publish social media posts across connected channels.",
    method: "POST",
    path: "/posts",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["draft", "schedule", "now"],
          description: "Whether to save as draft, schedule for date, or publish now.",
        },
        date: { type: "string", description: "Publish date in UTC ISO 8601 format." },
        shortLink: { type: "boolean", description: "Whether to shorten links in post text." },
        tags: {
          type: "array",
          description: "Tags attached to the post (pass an empty array if none).",
          items: {
            type: "object",
            properties: {
              value: { type: "string" },
              label: { type: "string" },
            },
            required: ["value", "label"],
          },
        },
        posts: {
          type: "array",
          description: "Per-channel post entries.",
          items: {
            type: "object",
            properties: {
              integration: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              },
              value: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    content: { type: "string" },
                    id: { type: "string" },
                    image: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          path: { type: "string" },
                        },
                        required: ["id", "path"],
                      },
                    },
                  },
                  required: ["content"],
                },
              },
              group: { type: "string" },
              settings: { type: "object", additionalProperties: true },
            },
            required: ["integration", "value"],
          },
        },
        order: { type: "string" },
        inter: { type: "number" },
      },
      required: ["type", "date", "shortLink", "tags", "posts"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "deletePost",
    description: "Delete a post by ID (and other posts in its group).",
    method: "DELETE",
    path: "/posts/{id}",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Post ID." },
      },
      required: ["id"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "deletePostByGroup",
    description: "Delete all posts belonging to a post group.",
    method: "DELETE",
    path: "/posts/group/{group}",
    inputSchema: {
      type: "object",
      properties: {
        group: { type: "string", description: "Post group identifier." },
      },
      required: ["group"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "changePostStatus",
    description: "Switch an unpublished post between draft and schedule.",
    method: "PUT",
    path: "/posts/{id}/status",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Post ID." },
        status: { type: "string", enum: ["draft", "schedule"] },
      },
      required: ["id", "status"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "updatePostSettings",
    description: "Update provider-specific settings on a scheduled post or draft.",
    method: "PUT",
    path: "/posts/{id}/settings",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Post ID." },
        settings: { type: "object", additionalProperties: true },
      },
      required: ["id", "settings"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "updatePostAttachments",
    description: "Replace the media attachments on a scheduled post or draft.",
    method: "PUT",
    path: "/posts/{id}/attachments",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Post ID." },
        attachments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              path: { type: "string" },
              thumbnailTimestamp: { type: "number" },
            },
            required: ["id", "path"],
          },
        },
      },
      required: ["id", "attachments"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "getAnalytics",
    description: "Get analytics metrics for a connected channel over a period.",
    method: "GET",
    path: "/analytics/{integration}",
    inputSchema: {
      type: "object",
      properties: {
        integration: { type: "string", description: "Connected channel (integration) ID." },
        date: { type: "string", description: "Period in days (for example 7, 30, or 90)." },
      },
      required: ["integration", "date"],
    },
    readOnly: true,
    queryParameters: ["date"],
    headerParameters: [],
  },
  {
    id: "getPostAnalytics",
    description: "Get analytics metrics for a published post.",
    method: "GET",
    path: "/analytics/post/{postId}",
    inputSchema: {
      type: "object",
      properties: {
        postId: { type: "string", description: "Published post ID." },
        date: { type: "string", description: "Period in days (for example 7, 30, or 90)." },
      },
      required: ["postId", "date"],
    },
    readOnly: true,
    queryParameters: ["date"],
    headerParameters: [],
  },
  {
    id: "listMedia",
    description: "List uploaded images and videos in the Postiz media library.",
    method: "GET",
    path: "/media",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "Optional 1-based page number." },
        search: { type: "string", description: "Optional filename search query." },
      },
    },
    readOnly: true,
    queryParameters: ["page", "search"],
    headerParameters: [],
  },
  {
    id: "uploadFromUrl",
    description: "Upload an image or video to the Postiz media library from a public URL.",
    method: "POST",
    path: "/upload-from-url",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public URL of the media file." },
        adjust: {
          type: "boolean",
          description:
            "Scale or transcode the uploaded media to platform limits in the background.",
        },
      },
      required: ["url"],
    },
    readOnly: false,
    queryParameters: [],
    headerParameters: [],
  },
  {
    id: "getMediaStatus",
    description: "Check whether an uploaded media item has finished background processing.",
    method: "GET",
    path: "/media/{id}/status",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Uploaded media ID." },
      },
      required: ["id"],
    },
    readOnly: true,
    queryParameters: [],
    headerParameters: [],
  },
];

const API_SOURCE_PRESETS = new Map<string, ApiSourcePreset>([
  [
    "postiz-api",
    {
      id: "postiz-api",
      baseUrl: "https://api.postiz.com/public/v1",
      // Postiz Public API accepts the raw API key directly in the Authorization header.
      auth: { type: "header", name: "Authorization" },
      verifyPath: "/is-connected",
      operations: POSTIZ_API_OPERATIONS,
    },
  ],
]);

/** Applies a preset named in an MCP install: its fixed URL and bearer (or no) auth, so clients send
 * only the id. A sign-in preset is saved as an MCP server instead; older clients that still
 * send its id with a token install it here. Stored configs keep only fixed-URL preset ids; the rest store as custom. */
export function applyMcpSourcePreset(
  source: string,
  config: Record<string, unknown>,
): { source: string; config: Record<string, unknown> } {
  const preset = MCP_SOURCE_PRESETS.find(
    (entry) => entry.id === config.preset && (entry.kind ?? "mcp") === "mcp",
  );
  if (!preset) return { source, config: { ...config, preset: "custom" } };
  return {
    source: preset.url ?? source,
    config: {
      ...config,
      preset: preset.url ? preset.id : "custom",
      auth: { type: preset.noAuth ? "none" : "bearer" },
    },
  };
}

export async function prepareApiSourcePreset(input: {
  presetId: unknown;
  credential?: string;
  signal?: AbortSignal;
  remote: RemoteTransportDependencies & RemoteUrlPolicy;
}): Promise<{
  source: string;
  config: {
    preset: string;
    auth: z.infer<typeof AuthSchema>;
    headers: Record<string, string>;
    operations: ApiSourceOperation[];
  };
}> {
  const preset =
    typeof input.presetId === "string" ? API_SOURCE_PRESETS.get(input.presetId) : undefined;
  if (!preset) throw new ConnectionSetupError("Unknown API preset");
  requireCredential(preset.auth, input.credential);
  await checkConnectorSource(
    () => assertSafeRemoteUrl(preset.baseUrl, input.remote.resolveHostname, input.remote),
    input,
  );
  await checkConnectorSource(
    () => verifyApiPresetCredential(preset, input.credential, input.signal, input.remote),
    input,
  );
  return {
    source: preset.baseUrl,
    config: {
      preset: preset.id,
      auth: preset.auth,
      headers: {},
      operations: preset.operations,
    },
  };
}

async function verifyApiPresetCredential(
  preset: ApiSourcePreset,
  credential: string | undefined,
  signal: AbortSignal | undefined,
  remote: RemoteTransportDependencies & RemoteUrlPolicy,
): Promise<void> {
  const base = new URL(preset.baseUrl);
  const prefix = base.pathname.replace(/\/$/, "");
  base.pathname = `${prefix}/${preset.verifyPath.replace(/^\//, "")}`;
  base.search = "";
  base.hash = "";
  const headers: Record<string, string> = { accept: "application/json" };
  applyCredential(base, headers, preset.auth, credential);
  const safeFetch = createSafeRemoteFetch(remote.fetch, remote.resolveHostname, remote);
  try {
    const response = await safeFetch(base, {
      method: "GET",
      headers,
      signal: combineSignals(signal, AbortSignal.timeout(15_000)),
    });
    cancelResponseBody(response);
    if (response.status === 401 || response.status === 403) {
      throw new ConnectionSetupError("The API key was rejected. Check your key and try again.");
    }
    if (!response.ok) {
      throw new ConnectionSetupError(`API verification returned HTTP ${response.status}`);
    }
  } finally {
    await bestEffort("close api verification fetch", safeFetch.close());
  }
}
