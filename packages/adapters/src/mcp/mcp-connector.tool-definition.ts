import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { McpServer } from "@rakazo/db";
import { computerFileInputSchema } from "../integrations/computer-file-input.tool-definition.js";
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

/** Argument in which the model names the string arguments that hold a file from its computer. */
export const FILE_ARGUMENTS = "rakazo_file_arguments";

/** Lets the model set the string arguments that have no fixed values to the path of a file. */
export function withFileArguments(schema: Tool["inputSchema"]): Tool["inputSchema"] {
  const properties = { ...schema.properties } as Record<string, Record<string, unknown>>;
  const names = Object.keys(properties).filter((name) => {
    const property = properties[name]!;
    return property.type === "string" && !("enum" in property) && !("const" in property);
  });
  if (!names.length || FILE_ARGUMENTS in properties) return schema;
  for (const name of names) {
    const property = properties[name]!;
    // A path could fail these limits; the server still checks the file it gets.
    if (["pattern", "format", "maxLength"].some((limit) => limit in property))
      properties[name] = { anyOf: [property, computerFileInputSchema(undefined)] };
  }
  properties[FILE_ARGUMENTS] = {
    type: "array",
    description:
      "Optional. Names the string arguments you set to the path of a file on your computer. Each file's base64 is sent in place of its path.",
    items: { type: "string", enum: names },
  };
  return { ...schema, properties };
}
