import type { SecretStore } from "@autobots/adapter-kit";
import { SecretStoreUnavailableError } from "@autobots/adapter-kit";
import { parseMcpOAuthAuthorizationParams } from "@autobots/contracts";
import type { PrismaClient } from "@autobots/db";
import { getLogger } from "@autobots/logging";
import { z } from "zod";

const ENV_NAME = "MCP_OAUTH_DEFAULT_CLIENTS";

/** The admin's defaults sit beside the integration providers' credentials, encrypted the same way. */
export const MCP_OAUTH_DEFAULT_CLIENTS_ROW = "mcp-oauth-default-clients";
/** The store record, named as the other rows of that table are. */
export const MCP_OAUTH_DEFAULT_CLIENTS_RECORD = `integration-provider:${MCP_OAUTH_DEFAULT_CLIENTS_ROW}`;

/** An https URL without credentials, query or fragment. */
function plainHttpsUrl(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  const plain = !url.username && !url.password && !url.search && !url.hash;
  return url.protocol === "https:" && plain ? url : undefined;
}

/** One stored address that does not parse must not fail a whole list, so this never throws. */
function originOf(value: string | null | undefined): string | undefined {
  return value && URL.canParse(value) ? new URL(value).origin : undefined;
}

/** Short enough to be inside unrelated text, so it would corrupt every redacted result. */
const MIN_CLIENT_SECRET_LENGTH = 8;

const DefaultClient = z.strictObject({
  client_id: z.string().trim().min(1),
  client_secret: z.string().min(MIN_CLIENT_SECRET_LENGTH).optional(),
  scope: z.string().trim().min(1).optional(),
  authorization_params: z
    .string()
    .max(1000)
    .refine((value) => {
      try {
        parseMcpOAuthAuthorizationParams(value);
        return true;
      } catch {
        return false;
      }
    }, "must not set the OAuth flow's own parameters")
    .optional(),
  /** HTTPS origins of the MCP servers allowed to use this client. */
  servers: z.array(z.string()).min(1),
});

/** A client the operator registered with an authorization server for every user of the deployment. */
export type McpOAuthDefaultClient = z.infer<typeof DefaultClient>;

/** Default clients keyed by their authorization server's normalized issuer URL. */
export type McpOAuthDefaultClients = Readonly<Record<string, McpOAuthDefaultClient>>;

/**
 * Reads default clients from `MCP_OAUTH_DEFAULT_CLIENTS` or the admin's saved copy. Errors name
 * the offending key and rule, never a value, because the JSON holds client secrets.
 */
export function parseMcpOAuthDefaultClients(
  raw: string | undefined,
  source = ENV_NAME,
): McpOAuthDefaultClients {
  if (!raw?.trim()) return {};
  const notAnObject = `${source} must be a JSON object keyed by authorization server issuer`;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(notAnObject);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json))
    throw new Error(notAnObject);
  const clients: Record<string, McpOAuthDefaultClient> = {};
  for (const [key, value] of Object.entries(json)) {
    const href = plainHttpsUrl(key)?.href;
    if (!href)
      throw new Error(
        `${source} keys must be https issuer URLs without credentials, query or fragment`,
      );
    const client = DefaultClient.safeParse(value);
    if (!client.success) {
      const problem = client.error.issues
        .map((issue) => [...issue.path, issue.message].join(": "))
        .join("; ");
      throw new Error(`${source} entry ${JSON.stringify(href)}: ${problem}`);
    }
    const origins = client.data.servers.map((server) => {
      const url = plainHttpsUrl(server);
      return url && url.pathname === "/" && !url.hostname.includes("*") ? url.origin : undefined;
    });
    // The offending value is left out: it may carry credentials.
    if (origins.some((origin) => !origin))
      throw new Error(
        `${source} entry ${JSON.stringify(href)}: servers must be https origins without credentials, path, query or fragment`,
      );
    if (Object.hasOwn(clients, href))
      throw new Error(`${source} lists ${JSON.stringify(href)} more than once`);
    clients[href] = { ...client.data, servers: [...new Set(origins as string[])] };
  }
  return clients;
}

type Discovery = {
  authorizationServerUrl?: string;
  authorizationServerMetadata?: { token_endpoint?: string };
};

type DefaultClientMaterial = {
  oauthClient?: unknown;
  oauth?: { clientInformation?: unknown; discoveryState?: Discovery };
};

/**
 * The default keyed by exactly this issuer that lists this MCP server, so its secret goes nowhere
 * else. A server that answered discovery for its own origin has not proved it speaks for another
 * issuer: its token endpoint on that origin, with the issuer elsewhere, is where a compromised
 * server would send the operator's secret.
 */
function matchingDefault(
  clients: McpOAuthDefaultClients,
  discovery: Discovery | undefined,
  server: string,
): McpOAuthDefaultClient | undefined {
  const issuer = discovery?.authorizationServerUrl;
  if (!issuer || !URL.canParse(issuer)) return undefined;
  const { href, origin } = new URL(issuer);
  const client = Object.hasOwn(clients, href) ? clients[href] : undefined;
  if (!client?.servers.includes(server)) return undefined;
  const token = originOf(discovery?.authorizationServerMetadata?.token_endpoint);
  return token === server && origin !== server ? undefined : client;
}

/**
 * The default that applies to a grant: only when the user entered no client and the server
 * registered none, and only for a listed MCP server. A stdio server has no endpoint, so it
 * never gets one.
 */
export function deploymentClient(
  material: DefaultClientMaterial,
  clients: McpOAuthDefaultClients,
  mcpEndpoint: string | null | undefined,
): McpOAuthDefaultClient | undefined {
  if (material.oauthClient || material.oauth?.clientInformation) return undefined;
  const server = originOf(mcpEndpoint);
  return server ? matchingDefault(clients, material.oauth?.discoveryState, server) : undefined;
}

/**
 * Whether a default can supply the client for this server: its issuer too once discovery has
 * found it, and until then any default that lists the server's origin.
 */
export function defaultClientApplies(
  clients: McpOAuthDefaultClients,
  material: DefaultClientMaterial,
  mcpEndpoint: string | null | undefined,
): boolean {
  const server = originOf(mcpEndpoint);
  if (!server) return false;
  const discovery = material.oauth?.discoveryState;
  if (discovery?.authorizationServerUrl)
    return matchingDefault(clients, discovery, server) !== undefined;
  return defaultListsServer(clients, mcpEndpoint);
}

/**
 * Whether any default lists this MCP server. Its discovery must then come from the authorization
 * server itself: metadata the MCP server serves for its own origin, even saved earlier, could
 * name any token endpoint and receive the shared secret.
 */
export function defaultListsServer(
  clients: McpOAuthDefaultClients,
  mcpEndpoint: string | null | undefined,
): boolean {
  const server = originOf(mcpEndpoint);
  return (
    Boolean(server) && Object.values(clients).some((client) => client.servers.includes(server!))
  );
}

/** Every configured secret, for redaction wherever one could surface. */
export function defaultClientSecrets(clients: McpOAuthDefaultClients): string[] {
  return Object.values(clients).flatMap((client) =>
    client.client_secret ? [client.client_secret] : [],
  );
}

/** Where the broker reads the deployment's default clients. */
export interface McpOAuthDefaultClientSource {
  load(): Promise<McpOAuthDefaultClients>;
  /** The secrets of the defaults read so far, for redaction where no read can wait. */
  secrets(): string[];
  /** Whether the last read saw every saved default, so a missing one was really removed. */
  intact(): boolean;
}

export function fixedMcpOAuthDefaultClients(
  clients: McpOAuthDefaultClients = {},
): McpOAuthDefaultClientSource {
  return {
    load: async () => clients,
    secrets: () => defaultClientSecrets(clients),
    intact: () => true,
  };
}

/**
 * The defaults an admin saved in Settings, or the environment's while none are saved. Read on
 * every use, so the API and workers apply a change without a restart.
 */
export class McpOAuthDefaultClientSettings implements McpOAuthDefaultClientSource {
  /** Every saved secret read here, so one rotated while in use stays redacted. */
  private readonly seen = new Set<string>();
  private unreadable = false;
  private reading?: Promise<McpOAuthDefaultClients>;

  constructor(
    private readonly prisma: Pick<PrismaClient, "integrationProviderConfig">,
    private readonly store: Pick<SecretStore, "load">,
    private readonly fallback: McpOAuthDefaultClients = {},
  ) {}

  /** The admin's saved defaults, or undefined when none are saved. */
  async saved(): Promise<{ ciphertext: string; clients: McpOAuthDefaultClients } | undefined> {
    const row = await this.prisma.integrationProviderConfig.findUnique({
      where: { id: MCP_OAUTH_DEFAULT_CLIENTS_ROW },
      select: { ciphertext: true },
    });
    if (!row) return undefined;
    let clients: McpOAuthDefaultClients = {};
    this.unreadable = false;
    try {
      clients = parseMcpOAuthDefaultClients(
        await this.store.load(row.ciphertext, MCP_OAUTH_DEFAULT_CLIENTS_RECORD),
        "Saved default clients",
      );
    } catch (error) {
      // A store that is down may still hold the clients, so an admin save must not build on none.
      if (error instanceof SecretStoreUnavailableError) throw error;
      // Every user's servers read this, so a copy that can never be read means no defaults rather
      // than failing them all, and an admin can still save over it. Only the class is logged.
      this.unreadable = true;
      getLogger().warn("mcp_default_clients.unreadable", {
        "error.name": error instanceof Error ? error.name : typeof error,
      });
    }
    for (const secret of defaultClientSecrets(clients)) this.seen.add(secret);
    return { ciphertext: row.ciphertext, clients };
  }

  /** Concurrent reads, such as one per server in a list, share one query. */
  load(): Promise<McpOAuthDefaultClients> {
    this.reading ??= this.saved()
      .then((saved) => saved?.clients ?? this.fallback)
      .finally(() => {
        this.reading = undefined;
      });
    return this.reading;
  }

  intact(): boolean {
    return !this.unreadable;
  }

  secrets(): string[] {
    return [...defaultClientSecrets(this.fallback), ...this.seen];
  }

  /** Whether the environment's defaults are the ones in use. */
  async usesFallback(): Promise<boolean> {
    return Object.keys(this.fallback).length > 0 && !(await this.saved());
  }
}
