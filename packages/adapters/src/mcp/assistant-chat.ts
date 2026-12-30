import type { AdapterContext, ConnectorProvider, ConnectorRoute } from "@rakazo/adapter-kit";
import { assistantConnectionMode, assistantChatTools as tools } from "@rakazo/contracts";
import { ClientError, isRecord } from "@rakazo/core";
import { sha256Hex } from "@rakazo/core/node/opaque-token";
import type { McpServer, PrismaClient } from "@rakazo/db";
import { personalOrganizationSlug, usableMcpServerIn } from "@rakazo/db";
import { mcpToolAllowed, mcpToolName } from "./mcp-tool-permissions.js";

const directRoutes = new WeakSet<ConnectorRoute>();

export function modelVisible({ server }: { server: Pick<McpServer, "transport" | "endpoint"> }) {
  return assistantConnectionMode(server) !== "direct";
}

type Connection = {
  mode: keyof typeof tools;
  serverId: string;
  revision: number;
  spaceId: string;
  userId: string;
  botId: string;
};

class AssistantUnavailableError extends ClientError {
  constructor() {
    super(
      "CONFLICT",
      "The private assistant connection is unavailable. Check its access and reconnect.",
    );
  }
}

export class AssistantNotSentError extends Error {}

export class AssistantDeliveryError extends Error {
  constructor(readonly delivery: "denied" | "dispatched") {
    super(delivery);
  }
}

export async function requireAssistantConnection(
  db: Pick<PrismaClient, "botMcpServer" | "spacePolicy">,
  connection: Connection,
): Promise<McpServer> {
  const { serverId, revision, userId, spaceId, botId, mode } = connection;
  const assignment = await db.botMcpServer.findFirst({
    where: {
      userId,
      spaceId,
      botId,
      serverId,
      bot: { userId, spaceId, archivedAt: null },
      server: {
        ...(await usableMcpServerIn(db, connection)),
        userId,
        spaceId,
        revision,
        space: {
          isDefault: true,
          createdByUserId: userId,
          organization: { slug: personalOrganizationSlug(userId) },
        },
        organizationId: null,
        installId: null,
        allBots: false,
        allSpaces: false,
        secretId: { not: null },
        availableIn: { none: { spaceId: { not: spaceId } } },
        assignments: { none: { NOT: { botId, userId, spaceId } } },
      },
    },
    include: { server: true },
  });
  if (
    !assignment ||
    assistantConnectionMode(assignment.server) !== mode ||
    !mcpToolAllowed(assignment, tools[mode])
  )
    throw new AssistantUnavailableError();
  return assignment.server;
}

function operationId(...values: (string | number)[]) {
  return sha256Hex(JSON.stringify(values));
}

export function assistantOperation(
  server: McpServer,
  route: ConnectorRoute,
  botId: string,
  executionId: string,
) {
  const mode = assistantConnectionMode(server);
  if (directRoutes.has(route) !== (mode === "direct")) return false;
  if (!mode) return;
  if (route.resourceRevision !== server.revision || route.toolName !== tools[mode]) return false;
  return { mode, id: operationId(server.id, botId, executionId) };
}

export async function executeAssistantChat({
  prisma,
  connector,
  sourceMessageId,
  runId,
  text,
  signal,
  ...scope
}: Omit<Connection, "mode"> & {
  prisma: PrismaClient;
  connector: ConnectorProvider | undefined;
  sourceMessageId: string;
  runId: string;
  text: string;
  signal: AbortSignal;
}): Promise<string> {
  if (!connector) throw new AssistantNotSentError();
  const connection = { ...scope, mode: "direct" } as const;
  const server = await requireAssistantConnection(prisma, connection).catch(() => {
    throw new AssistantNotSentError();
  });
  const { botId, spaceId, userId, revision } = scope;
  const executionId = operationId(server.id, revision, sourceMessageId);
  const context: AdapterContext = {
    operationId: executionId,
    traceId: runId,
    runId,
    botId,
    spaceId,
    userId,
    signal,
  };
  const route: ConnectorRoute = {
    connectorId: "mcp",
    resourceId: server.id,
    resourceRevision: revision,
    toolName: tools.direct,
  };
  directRoutes.add(route);
  signal.throwIfAborted();
  const call = { executionId, tool: mcpToolName(server.slug, tools.direct), args: { text }, route };
  let reply: string | undefined;
  for await (const event of connector.execute(call, context)) {
    if (event.type === "log") continue;
    if (event.type !== "result" || reply !== undefined) throw new AssistantUnavailableError();
    const result = event.data;
    if (isRecord(result) && result.isError === true && isRecord(result._meta)) {
      const delivery = result._meta["rakazo.dev/delivery"];
      if (delivery === "not-sent") throw new AssistantNotSentError();
      if (delivery === "denied" || delivery === "dispatched")
        throw new AssistantDeliveryError(delivery);
    }
    if (
      !isRecord(result) ||
      result.isError ||
      !Array.isArray(result.content) ||
      result.content.length !== 1
    )
      throw new AssistantUnavailableError();
    const [block] = result.content;
    if (
      !isRecord(block) ||
      block.type !== "text" ||
      typeof block.text !== "string" ||
      !block.text.trim()
    )
      throw new AssistantUnavailableError();
    reply = block.text;
  }
  if (!reply) throw new AssistantUnavailableError();
  signal.throwIfAborted();
  await requireAssistantConnection(prisma, connection);
  return reply;
}
