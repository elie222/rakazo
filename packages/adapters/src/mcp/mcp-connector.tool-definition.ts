import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectorRoute, ConnectorTool } from "@rakazo/adapter-kit";
import type { McpServer } from "@rakazo/db";
import { MAX_GROUP_LENGTH } from "../tools/lazy-tool-catalog.tool-definition.js";

/** Route name of the stand-in tool for an assigned server whose discovery failed. */
export const UNAVAILABLE_TOOL = "__rakazo_unavailable";

/** Source label in the lazy catalog. A generated slug can be an opaque id, so the server's name is what the model sees. */
export function mcpCatalogGroup(server: { name?: string | null; slug: string }): string {
  const name = server.name?.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return (name || server.slug).slice(0, MAX_GROUP_LENGTH);
}

export function mcpCatalogGroups(
  servers: readonly Pick<McpServer, "id" | "name" | "slug">[],
): Map<string, string> {
  const groups = new Map<string, string>();
  const counts = new Map<string, number>();
  const sources = servers.map((server) => {
    const label = mcpCatalogGroup(server);
    groups.set(server.id, label);
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return { server, label, key };
  });

  // Reserve unique names first. Sort by id so even shared slugs get stable labels.
  const used = new Set(sources.filter(({ key }) => counts.get(key) === 1).map(({ key }) => key));
  const collisions = sources.filter(({ key }) => counts.get(key) !== 1);
  collisions.sort((a, b) => a.server.id.localeCompare(b.server.id));
  for (const { server, label: name } of collisions) {
    let suffix = ` (${server.slug})`;
    let label = name.slice(0, MAX_GROUP_LENGTH - suffix.length) + suffix;
    for (let index = 2; used.has(label.toLowerCase()); index++) {
      suffix = ` (${server.slug}, ${index})`;
      label = name.slice(0, MAX_GROUP_LENGTH - suffix.length) + suffix;
    }
    used.add(label.toLowerCase());
    groups.set(server.id, label);
  }
  return groups;
}

/** Stand-in for an assigned server whose tools could not be listed, so the model can say
 * why instead of concluding the server is not assigned. Calling it returns the reason. */
export function unavailableTool(
  server: Pick<McpServer, "id" | "name" | "slug" | "revision">,
  reason: string,
  catalogGroup = mcpCatalogGroup(server),
): ConnectorTool {
  const brief = reason.length > 400 ? `${reason.slice(0, 400)}...` : reason;
  return {
    name: `mcp__${server.slug}__unavailable`,
    description: `The MCP server "${server.name}" is assigned to you but is unavailable right now, so none of its tools can be used. Reason: ${brief}. Tell the user it failed to start rather than saying it is not assigned. Calling this tool returns the same error.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    route: {
      connectorId: "mcp",
      resourceId: server.id,
      resourceRevision: server.revision,
      toolName: UNAVAILABLE_TOOL,
      catalogGroup,
    },
  };
}

/** Argument through which the model marks string arguments that hold a file from its computer. */
export const FILE_ARGUMENTS = "rakazo_file_arguments";

/**
 * The string arguments a file can be attached to, unless the tool has an argument of that name. An
 * argument limited to fixed values cannot hold a path or a file.
 */
export function fileArgumentNames(schema: Tool["inputSchema"]): string[] | undefined {
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!properties || FILE_ARGUMENTS in properties) return undefined;
  const names = Object.keys(properties).filter((name) => {
    const property = properties[name];
    return property?.type === "string" && !("enum" in property) && !("const" in property);
  });
  return names.length > 0 ? names : undefined;
}

/** Whether a call uses the attachment its tool was offered. An empty list attaches nothing. */
export function attachesFile(
  route: ConnectorRoute | undefined,
  args: Record<string, unknown>,
): boolean {
  if (!route?.fileArguments || !Object.hasOwn(args, FILE_ARGUMENTS)) return false;
  const files = args[FILE_ARGUMENTS];
  return !Array.isArray(files) || files.length > 0;
}

/** Keywords that limit a string, so a path set in its place could fail them. */
const STRING_LIMITS = [
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "contentEncoding",
  "contentMediaType",
];

/**
 * Offers file attachment on a tool's string arguments: the model sets one to a file's path. An
 * argument whose own pattern, format or length would reject a path also accepts a plain string;
 * the server still checks the value it gets.
 */
export function withFileArguments(schema: Tool["inputSchema"]): Tool["inputSchema"] {
  const names = fileArgumentNames(schema);
  if (!names) return schema;
  const properties = { ...schema.properties } as Record<string, unknown>;
  for (const name of names) {
    const property = properties[name] as Record<string, unknown>;
    if (!STRING_LIMITS.some((keyword) => keyword in property)) continue;
    properties[name] = {
      anyOf: [
        property,
        {
          type: "string",
          description: `The path of a file on your computer, listed in ${FILE_ARGUMENTS}.`,
        },
      ],
    };
  }
  return {
    ...schema,
    properties: {
      ...properties,
      [FILE_ARGUMENTS]: {
        type: "array",
        description:
          "Optional. Names the string arguments you set to the path of a file on your computer. Each file's base64 is sent in place of its path.",
        items: { type: "string", enum: names },
      },
    },
  };
}
