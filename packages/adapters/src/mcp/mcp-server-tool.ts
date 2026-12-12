import type { McpTransport, MessageBlock } from "@rakazo/contracts";
import { McpRemoteEndpointSchema, McpTransportSchema, spaceToolKey } from "@rakazo/contracts";
import { deriveMcpSlug } from "@rakazo/core";
import type { McpServer } from "@rakazo/db";
import {
  allowConnectedTool,
  assertToolAllowed,
  availableInSpace,
  isUniqueViolation,
  organizationServerAt,
  ToolNotAllowedError,
  withMcpApprovalTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { toStringRecord } from "../memory/memory-provider-factory.js";
import { persistMessageInTransaction, runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { resolveCanonicalMcpEndpoint } from "./mcp-canonical-endpoint.js";
import { removeMcpServersInTransaction } from "./mcp-server-removal.js";
import { assertNoMcpEndpointCredential, assertSafeRemoteUrl } from "./remote-mcp.js";

export { deriveMcpSlug } from "@rakazo/core";

const MAX_HEADERS = 32;

export type ParsedMcpServerArgs = {
  slug: string;
  name: string;
  description: string;
  transport: Exclude<McpTransport, "stdio">;
  endpoint: string;
  headers: Record<string, string>;
  secret?: string;
  assignToSelf: boolean;
};

/** Returns undefined for anything that would fail server-side validation,
 * so the model gets a single actionable error instead of a partial create. */
export function parseMcpServerToolArgs(
  args: Record<string, unknown>,
): ParsedMcpServerArgs | undefined {
  const name = typeof args.name === "string" ? args.name.trim().slice(0, 120) : "";
  if (!name) return undefined;
  const parsedTransport = McpTransportSchema.safeParse(args.transport);
  if (!parsedTransport.success || parsedTransport.data === "stdio") return undefined;
  const transport = parsedTransport.data;

  const endpoint = typeof args.endpoint === "string" ? args.endpoint.trim() : "";
  if (!McpRemoteEndpointSchema.safeParse(endpoint).success) return undefined;

  const headers = toStringRecord(args.headers);
  if (Object.keys(headers).length > MAX_HEADERS) return undefined;

  return {
    slug: deriveMcpSlug(name),
    name,
    description: typeof args.description === "string" ? args.description.slice(0, 2000) : "",
    transport,
    endpoint,
    headers,
    secret:
      typeof args.secret === "string" && args.secret ? args.secret.slice(0, 16384) : undefined,
    assignToSelf: args.assign_to_self !== false,
  };
}

/** Serialized credential blob for the encrypted secret store; null when the
 * server has no static credential material. */
export function buildMcpCredentialBlob(parsed: {
  secret?: string;
  /** Stdio launch arguments, which may carry tokens. */
  args?: string[];
  env?: Record<string, string>;
  files?: Record<string, string>;
  headers?: Record<string, string>;
  oauthClient?: {
    clientId: string;
    clientSecret?: string;
    scope?: string;
    authorizationServer?: string;
    authorizationParams?: string;
  } | null;
}): string | null {
  const env = parsed.env ?? {};
  const headers = parsed.headers ?? {};
  const files = parsed.files ?? {};
  const args = parsed.args ?? [];
  const client = parsed.oauthClient;
  if (
    !parsed.secret &&
    args.length === 0 &&
    !client &&
    Object.keys(env).length === 0 &&
    Object.keys(headers).length === 0 &&
    Object.keys(files).length === 0
  ) {
    return null;
  }
  return JSON.stringify({
    secret: parsed.secret,
    env,
    headers,
    ...(Object.keys(files).length > 0 ? { files } : {}),
    ...(args.length > 0 ? { args } : {}),
    ...(client
      ? {
          oauthClient: {
            client_id: client.clientId,
            ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
            ...(client.scope ? { scope: client.scope } : {}),
            ...(client.authorizationParams
              ? { authorization_params: client.authorizationParams }
              : {}),
            ...(client.authorizationServer
              ? { authorization_server: new URL(client.authorizationServer).href }
              : {}),
          },
        }
      : {}),
  });
}

/** Heuristic for whether the approval card should lead with OAuth: remote
 * servers without a static credential usually need browser authorization. */
export function needsOAuthProbe(parsed: {
  transport: string;
  secret?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}): boolean {
  if (parsed.transport === "stdio") return false;
  const env = parsed.env ?? {};
  const headers = parsed.headers ?? {};
  return !parsed.secret && Object.keys(env).length === 0 && Object.keys(headers).length === 0;
}

/** add_mcp_server: registers the server and, when asked, posts its approval card. */
export async function addMcpServerFromTool(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; userId: string; threadId: string; botId: string },
  botId: string,
  args: Record<string, unknown>,
  executionId: string,
) {
  // A local server runs on the deployment's own hosts, so only an admin adds one.
  if (args.transport === "stdio") {
    return {
      error: "Bots can't add local (stdio) MCP servers. Ask an admin to add it in Settings.",
    };
  }
  const parsed = parseMcpServerToolArgs(args);
  if (!parsed) {
    return {
      error:
        "Invalid MCP server details. Required: name, transport (streamable_http|sse), and an endpoint URL.",
    };
  }
  try {
    await assertSafeRemoteUrl(parsed.endpoint, deps.secretHttp?.resolveHostname, {
      allowPrivateEndpoint: deps.mcpAllowPrivateEndpoint === true,
    });
    assertNoMcpEndpointCredential(parsed.endpoint);
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Invalid MCP endpoint",
    };
  }
  if (!deps.secretStore) {
    return {
      error: "Secret storage is not available in this deployment.",
    };
  }
  try {
    await assertToolAllowed(deps.prisma, run);
  } catch (error) {
    if (error instanceof ToolNotAllowedError) return { error: error.message };
    throw error;
  }
  const endpoint =
    deps.secretHttp?.resolveHostname && !deps.secretHttp.fetch
      ? parsed.endpoint
      : await resolveCanonicalMcpEndpoint(parsed.endpoint, {
          fetch: deps.secretHttp?.fetch,
          resolveHostname: deps.secretHttp?.resolveHostname,
          allowPrivateEndpoint: deps.mcpAllowPrivateEndpoint === true,
        });
  const shared = await organizationServerAt(deps.prisma, run, endpoint);
  if (shared)
    return { error: `Your organization already added this MCP server as "${shared.name}".` };
  const credentialBlob = buildMcpCredentialBlob(parsed);
  let storedCredential: { id: string; ciphertext: string } | null = null;
  if (credentialBlob) {
    storedCredential = await deps.secretStore.put(credentialBlob, {
      operationId: executionId,
      traceId: executionId,
      spaceId: run.spaceId,
      userId: run.userId,
      botId,
      signal: new AbortController().signal,
    });
  }
  const oauthLikely = needsOAuthProbe(parsed);
  let serverRow: McpServer;
  let approvalEventSeq: number | undefined;
  let approvalResponseRunId: string | undefined;
  try {
    const created = await deps.prisma.$transaction(async (tx) => {
      if (storedCredential) {
        await tx.secret.create({
          data: {
            id: storedCredential.id,
            userId: run.userId,
            spaceId: run.spaceId,
            kind: "mcp",
            ciphertext: storedCredential.ciphertext,
          },
        });
      }
      const server = await tx.mcpServer.create({
        data: {
          spaceId: run.spaceId,
          userId: run.userId,
          slug: parsed.slug,
          name: parsed.name,
          description: parsed.description,
          transport: parsed.transport,
          endpoint,
          headers: Object.fromEntries(Object.keys(parsed.headers).map((key) => [key, true])),
          secretId: storedCredential?.id,
          enabled: true,
        },
      });
      await allowConnectedTool(tx, run, [spaceToolKey("mcp", server.id)]);
      if (!parsed.assignToSelf) return { server };
      const blocks: MessageBlock[] = [
        {
          kind: "mcp_approval",
          name: server.name,
          serverId: server.id,
          transport: parsed.transport,
          endpoint,
          needsOAuth: oauthLikely,
          status: "pending",
        },
      ];
      const committed = await persistMessageInTransaction(
        tx,
        run,
        "bot",
        blocks,
        undefined,
        undefined,
        false,
        runLeaseFor(deps, run.id),
      );
      return {
        server,
        eventSeq: committed.eventSeq,
        firstResponseRunId: committed.firstResponseRunId,
      };
    });
    serverRow = created.server;
    approvalEventSeq = created.eventSeq;
    approvalResponseRunId = created.firstResponseRunId;
  } catch (error) {
    if (error instanceof ToolNotAllowedError) return { error: error.message };
    if (isUniqueViolation(error)) {
      return {
        error: `An MCP server named "${parsed.name}" already exists. Ask the user to remove it first or pick another name.`,
      };
    }
    throw error;
  }
  if (approvalEventSeq !== undefined) {
    await deps.events
      .notify(run.threadId, approvalEventSeq, approvalResponseRunId)
      .catch((error) => {
        getLogger().error("MCP approval realtime notification", error);
      });
  }
  return {
    ok: true,
    server_id: serverRow.id,
    next_step: parsed.assignToSelf
      ? `An approval card is in the chat. End your turn with one short sentence asking the user to ${oauthLikely ? "authorize" : "approve"} it there; the card already shows the server's details. You will be told when they connect it.`
      : "The server was registered without assigning it to this bot.",
  };
}

/** remove_mcp_server: removes one of the run owner's remote servers available in the run's space. */
export async function removeMcpServerFromTool(
  deps: Pick<ExecutorDeps, "prisma" | "events">,
  run: { spaceId: string; userId: string },
  args: Record<string, unknown>,
) {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) return { error: "Give the name of the MCP server to remove." };
  const servers = await deps.prisma.mcpServer.findMany({
    where: availableInSpace(run),
    select: { id: true, name: true, slug: true, transport: true, secretId: true },
  });
  const named = servers.filter((server) => server.name.toLowerCase() === name.toLowerCase());
  const slug = deriveMcpSlug(name);
  const matches = named.length > 0 ? named : servers.filter((server) => server.slug === slug);
  const remote = servers.filter((server) => server.transport !== "stdio");
  if (matches.length === 0) {
    return {
      error: `No MCP server named "${name}". Remote servers here: ${
        remote.map((server) => server.name).join(", ") || "none"
      }.`,
    };
  }
  if (matches.length > 1) {
    return {
      error: `More than one MCP server matches "${name}"; ask the user to remove it in Settings.`,
    };
  }
  const [server] = matches as [(typeof matches)[number]];
  if (server.transport === "stdio") {
    return { error: "Local (stdio) MCP servers are removed in Settings." };
  }
  const seqs = await withMcpApprovalTransaction(deps.prisma, (tx) =>
    removeMcpServersInTransaction(tx, run, [server]),
  );
  for (const event of seqs) {
    await deps.events.notify(event.threadId, event.seq);
  }
  return { ok: true, removed: server.name };
}
