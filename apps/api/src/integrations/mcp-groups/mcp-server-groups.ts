import { readFileSync } from "node:fs";
import { parseMcpOAuthAuthorizationParams } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import * as z from "zod";

/** Scopes as a space-separated string or a list; both mean the same set. */
const ScopesSchema = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => [
    ...new Set((Array.isArray(value) ? value.join(" ") : value).split(/\s+/).filter(Boolean)),
  ])
  .refine((scopes) => scopes.length > 0, "scopes must name at least one scope");

const WebUrlSchema = z
  .string()
  .trim()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password &&
        !url.hash &&
        // `new URL("https://host/mcp#").hash` is empty, but the endpoint contract rejects it.
        !value.endsWith("#")
      );
    } catch {
      return false;
    }
  }, "must be an http(s) URL without credentials or a fragment");

const GroupServerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  url: WebUrlSchema,
  /** Scopes to request for this server; a group's sign-in asks for the union of them all. */
  scopes: ScopesSchema,
});

const GroupSchema = z.object({
  /** Stable key kept in the database; lowercase letters, digits and dashes. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "must be lowercase letters, digits and dashes"),
  name: z.string().trim().min(1).max(120),
  /** A logo for the group's row in the apps list; without one the row shows the name's first letter. */
  icon: z
    .string()
    .trim()
    .max(2048)
    .url()
    .refine(
      (value) => URL.canParse(value) && new URL(value).protocol === "https:",
      "must be an https URL",
    )
    .optional(),
  /** The authorization server (issuer) every server in the group must publish. */
  issuer: WebUrlSchema,
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().min(1).max(4096).optional(),
  /** Extra authorization request parameters in query-string form. */
  authorizationParams: z
    .string()
    .trim()
    .max(1000)
    .refine((value) => {
      try {
        parseMcpOAuthAuthorizationParams(value);
        return true;
      } catch {
        return false;
      }
    }, "cannot set the OAuth flow's own parameters")
    .optional(),
  servers: z.array(GroupServerSchema).min(1).max(20),
});

export type McpServerGroupConfig = Omit<z.infer<typeof GroupSchema>, "servers"> & {
  servers: Array<z.infer<typeof GroupServerSchema> & { slug: string }>;
};

const SOURCE = "MCP_SERVER_GROUPS";

/** What an MCP server's sign-in is keyed on: the same address in another form is the same server. */
export function sameMcpEndpoint(a: string | null | undefined, b: string): boolean {
  return Boolean(a && URL.canParse(a) && new URL(a).href === new URL(b).href);
}

/** A server's name as a slug, unique per person across spaces, so it carries the group's id. */
function serverSlug(groupId: string, name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${groupId}-${base || "server"}`.slice(0, 64).replace(/-+$/, "");
}

/** The scopes a group's one sign-in asks for: every server's (or the chosen ones'), once. */
export function groupScope(
  group: McpServerGroupConfig,
  servers: McpServerGroupConfig["servers"] = group.servers,
): string {
  return [...new Set(servers.flatMap((server) => server.scopes))].join(" ");
}

/** The group's servers a connect names; every one when it names none. */
export function chosenServers(
  group: McpServerGroupConfig,
  names: string[] | undefined,
): McpServerGroupConfig["servers"] {
  if (!names) return group.servers;
  const unknown = names.find((name) => !group.servers.some((server) => server.name === name));
  if (unknown !== undefined)
    throw new ClientError("BAD_REQUEST", `${group.name} has no app named ${unknown}.`);
  return group.servers.filter((server) => names.includes(server.name));
}

/** The client a group would sign in with, as the OAuth broker takes it. */
export type McpOperatorClient = {
  clientId: string;
  clientSecret?: string;
  scope: string;
  authorizationParams?: string;
  authorizationServer: string;
};

/**
 * The operator's client for a server added on its own at an address a group lists: the
 * group's client and issuer, asking for that one server's scopes. Providers without dynamic
 * client registration (Google) can then sign in a single app directly.
 */
export function operatorClientFor(
  groups: McpServerGroupConfig[] | undefined,
  endpoint: string | null | undefined,
): McpOperatorClient | undefined {
  for (const group of groups ?? []) {
    const server = group.servers.find((candidate) => sameMcpEndpoint(endpoint, candidate.url));
    if (server)
      return {
        clientId: group.clientId,
        ...(group.clientSecret ? { clientSecret: group.clientSecret } : {}),
        scope: groupScope(group, [server]),
        ...(group.authorizationParams ? { authorizationParams: group.authorizationParams } : {}),
        authorizationServer: group.issuer,
      };
  }
  return undefined;
}

/**
 * Parses the operator's JSON. Failures name the field, never its value: the text holds a
 * client secret, so the underlying parser's message (which can quote input) is not passed on.
 */
export function parseMcpServerGroups(text: string, source = SOURCE): McpServerGroupConfig[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${source} must be valid JSON`);
  }
  const parsed = z.array(GroupSchema).safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const path = issue.path.map((part) =>
      typeof part === "number" ? `[${part}]` : `.${String(part)}`,
    );
    throw new Error(
      `${source} is invalid at ${path.join("") || "the top level"}: ${issue.message}`,
    );
  }
  const ids = new Set<string>();
  const endpoints = new Set<string>();
  // Slugs are unique per person across every group, not only within one.
  const slugs = new Set<string>();
  return parsed.data.map((group, groupIndex) => {
    if (ids.has(group.id)) throw new Error(`${source} lists the group "${group.id}" twice`);
    ids.add(group.id);
    const servers = group.servers.map((server, serverIndex) => {
      const href = new URL(server.url).href;
      // The address can carry a query token, so the error names the field and not the URL.
      if (endpoints.has(href))
        throw new Error(
          `${source} is invalid at [${groupIndex}].servers[${serverIndex}].url: listed more than once`,
        );
      endpoints.add(href);
      const slug = serverSlug(group.id, server.name);
      if (slugs.has(slug))
        throw new Error(`${source} uses the server slug "${slug}" more than once`);
      slugs.add(slug);
      return { ...server, slug };
    });
    return { ...group, servers };
  });
}

/** `MCP_SERVER_GROUPS` (JSON) or `MCP_SERVER_GROUPS_FILE` (a path to it). Neither: no groups. */
export function mcpServerGroupsFromEnv(source: NodeJS.ProcessEnv): McpServerGroupConfig[] {
  const inline = source.MCP_SERVER_GROUPS?.trim();
  const file = source.MCP_SERVER_GROUPS_FILE?.trim();
  if (inline && file) throw new Error("Set MCP_SERVER_GROUPS or MCP_SERVER_GROUPS_FILE, not both");
  if (inline) return parseMcpServerGroups(inline);
  if (!file) return [];
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (cause) {
    throw new Error("MCP_SERVER_GROUPS_FILE could not be read", { cause });
  }
  return parseMcpServerGroups(text, "MCP_SERVER_GROUPS_FILE");
}
