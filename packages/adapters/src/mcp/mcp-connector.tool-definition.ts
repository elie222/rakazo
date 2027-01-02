import type { ConnectorTool } from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";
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

/** Argument through which a bot marks text arguments it set to the path of a file. */
export const FILE_ARGUMENTS = "rakazo_file_arguments";

const alternatives = (schema: Record<string, unknown>) => [schema.anyOf, schema.oneOf].flat();

/** Whether an argument takes text that is not one of fixed values. */
function takesText(schema: unknown): boolean {
  if (!isRecord(schema) || "enum" in schema || "const" in schema) return false;
  return [schema.type].flat().includes("string") || alternatives(schema).some(takesText);
}

const isBase64 = (schema: unknown): boolean =>
  isRecord(schema) && (schema.format === "base64" || alternatives(schema).some(isBase64));

/**
 * Lets a bot send files from its computer in a tool's text arguments. A batch tool's arguments
 * name the actions to approve, so it takes none.
 */
export function withFileArguments(tool: ConnectorTool): ConnectorTool {
  const { properties } = tool.inputSchema;
  if (tool.batch || !isRecord(properties)) return tool;
  const names = Object.keys(properties).filter((name) => takesText(properties[name]));
  if (names.length === 0) return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        // A path is not base64, so an argument declared as base64 accepts one too.
        ...Object.fromEntries(
          Object.entries(properties).map(([name, schema]) => [
            name,
            isBase64(schema)
              ? {
                  anyOf: [
                    schema,
                    {
                      type: "string",
                      description: `Path of a file on your computer. Also name this argument in ${FILE_ARGUMENTS}.`,
                    },
                  ],
                }
              : schema,
          ]),
        ),
        [FILE_ARGUMENTS]: {
          type: "array",
          description:
            "To send a file from your computer, set an argument to its path and name that argument here. The file's base64 is sent in place of the path.",
          items: {
            type: "object",
            properties: { argument: { type: "string", enum: names } },
            required: ["argument"],
          },
        },
      },
    },
  };
}
