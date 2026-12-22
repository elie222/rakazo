import { createHash } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { organizationPolicyForSpace, readSpacePolicy } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import { sanitizeConnectorError } from "../../integrations/connector-safety.js";
import type { CatalogEntry } from "../../tools/lazy-tool-catalog.js";
import {
  CATALOG_EXECUTE,
  catalogEntries,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  resolveCatalogCall,
} from "../../tools/lazy-tool-catalog.js";
import { limitRemoteMcpPayload } from "../mcp-result-limit.js";
import { withoutDuplicatedStructuredText } from "../mcp-structured-text.js";
import { mcpContinuationApproval } from "../mcp-tool-permissions.js";
import type { LocalMcpServer, LocalMcpTool } from "./local-mcp-protocol.js";
import { localMcpCallResult, localMcpList } from "./local-mcp-protocol.js";

export const LOCAL_MCP_CONNECTOR_ID = "local-mcp";
const LIST_TIMEOUT_MS = 5_000;
const MAX_REMEMBERED = 1_000;
const OFFLINE = "The computer this server runs on is offline, so nothing was run.";

type Listed = { deviceId: string; connected: boolean; server: LocalMcpServer };

/** A member's own servers are off where the organization or Space limits which tools run. */
export async function localMcpAllowed(
  prisma: Pick<PrismaClient, "spacePolicy" | "space">,
  spaceId: string,
): Promise<boolean> {
  const [space, organization] = await Promise.all([
    readSpacePolicy(prisma, spaceId),
    organizationPolicyForSpace(prisma, spaceId),
  ]);
  return space.allowedTools === null && organization.allowPersonalMcp;
}

/**
 * Tool servers a person approved on their own paired computer, beside the servers this deployment
 * reaches itself. The computer owns every launch and approval; this side holds only names, tool
 * schemas and the ids the computer issued. Only a run its owner started has an `ownerChat`, so no
 * other run lists or calls one.
 */
export class LocalMcpConnector implements ConnectorProvider {
  private devices: UserDeviceGateway | undefined;
  /** Keeps the offered tools steady while a computer is briefly offline; calls still refuse. */
  private readonly remembered = new Map<string, LocalMcpServer[]>();

  constructor(private readonly prisma: PrismaClient) {}

  useDevices(devices: UserDeviceGateway | undefined) {
    this.devices = devices;
  }

  describe() {
    return {
      id: LOCAL_MCP_CONNECTOR_ID,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: false, secretsBrokered: true },
    };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const listed = await this.listed(context);
    if (!listed) return [];
    const entries = catalogFor(listed);
    const tools = lazyCatalogTools("local_mcp", LOCAL_MCP_CONNECTOR_ID, "on-device MCP", entries);
    // Still reachable through find_tool, for a server connected later in the run.
    return entries.length ? tools : tools.map((tool) => ({ ...tool, deferred: true }));
  }

  async resolveCall(call: ConnectorCall, context: AdapterContext) {
    if (call.route?.resourceId || call.route?.toolName !== CATALOG_EXECUTE) return undefined;
    const listed = (await this.listed(context)) ?? [];
    const resolved = resolveCatalogCall(call, catalogFor(listed));
    const target = listed.find((item) => resourceId(item) === resolved.tool.route?.resourceId);
    // Before the approval card, so nobody is asked about a call that cannot run.
    if (!target?.connected) throw new Error(OFFLINE);
    return resolved;
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    try {
      if (isLazyCatalogControlRoute(call.route)) {
        yield* executeLazyCatalogControl(
          call,
          catalogFor((await this.listed(context)) ?? []),
          (resolved) => this.execute(resolved, context),
        );
        return;
      }
      yield { type: "result", data: await this.call(call, context) };
    } catch (error) {
      context.signal.throwIfAborted();
      yield { type: "error", message: sanitizeConnectorError(error) };
    }
  }

  private async call(call: ConnectorCall, context: AdapterContext): Promise<unknown> {
    const [deviceId, serverId] = call.route?.resourceId?.split(".") ?? [];
    const toolName = call.route?.toolName;
    if (!deviceId || !serverId || !toolName) throw new Error(`Route required for ${call.tool}`);
    if (!(await this.available(context))) throw new Error("Not available in this run.");
    const answer = await this.request(
      context,
      deviceId,
      { kind: "call", serverId, tool: toolName, args: call.args },
      context.signal,
    );
    const result = localMcpCallResult.parse(answer);
    return limitRemoteMcpPayload({
      ...result,
      content: withoutDuplicatedStructuredText(
        result.content,
        result.structuredContent,
        result.isError === true,
      ),
    });
  }

  private async available(context: AdapterContext): Promise<boolean> {
    return Boolean(
      this.devices &&
        context.ownerChat &&
        context.botId &&
        (await localMcpAllowed(this.prisma, context.spaceId)),
    );
  }

  /** Every approved server on the owner's paired computers, or undefined without any computer. */
  private async listed(context: AdapterContext): Promise<Listed[] | undefined> {
    if (!(await this.available(context))) return undefined;
    const computers = (await this.devices!.list(context.userId)).filter((item) => !item.screenOnly);
    if (!computers.length) return undefined;
    const lists = await Promise.all(
      computers.map(async ({ deviceId, connected }) => {
        const servers = connected
          ? await this.listOn(deviceId, context)
          : (this.remembered.get(rememberKey(deviceId, context.spaceId)) ?? []);
        return servers.map((server) => ({ deviceId, connected, server }));
      }),
    );
    return lists.flat();
  }

  private async listOn(deviceId: string, context: AdapterContext): Promise<LocalMcpServer[]> {
    const key = rememberKey(deviceId, context.spaceId);
    try {
      const signal = deadlineSignal(LIST_TIMEOUT_MS, context.signal);
      const answer = await this.request(context, deviceId, { kind: "list" }, signal);
      const { servers } = localMcpList.parse(answer);
      this.remembered.delete(key);
      if (servers.length) this.remembered.set(key, servers);
      if (this.remembered.size > MAX_REMEMBERED)
        this.remembered.delete(this.remembered.keys().next().value!);
      return servers;
    } catch (error) {
      context.signal.throwIfAborted();
      // An older desktop app has none to list. The names on a computer stay out of the log.
      getLogger().debug("local_mcp.list_unavailable", {
        reason: error instanceof Error ? error.name : "unknown",
      });
      return [];
    }
  }

  private async request(
    context: AdapterContext,
    deviceId: string,
    operation:
      | { kind: "list" }
      | { kind: "call"; serverId: string; tool: string; args: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<unknown> {
    let answer: unknown;
    for await (const value of this.devices!.request<unknown>(
      context.userId,
      {
        method: "localMcp",
        botId: context.botId!,
        runId: context.runId,
        scope: { spaceId: context.spaceId, threadId: context.ownerChat!.threadId },
        operation,
      },
      signal,
      deviceId,
    ))
      answer = value;
    return answer;
  }
}

const rememberKey = (deviceId: string, spaceId: string) => `${deviceId}:${spaceId}`;
const resourceId = ({ deviceId, server }: Listed) => `${deviceId}.${server.id}`;

function catalogFor(listed: Listed[]): CatalogEntry[] {
  return catalogEntries(
    listed.flatMap((item) => item.server.tools.map((tool) => connectorTool(item, tool))),
  );
}

function connectorTool(item: Listed, tool: LocalMcpTool): ConnectorTool {
  const { annotations } = tool;
  return {
    name: localMcpToolName(item, tool.name),
    description: tool.description ?? tool.name,
    inputSchema: tool.inputSchema,
    // Without a read hint it asks, whatever its name says. A hint alone never skips asking.
    readOnly: annotations?.readOnlyHint === true && annotations.destructiveHint !== true,
    ...mcpContinuationApproval(tool.name),
    route: {
      connectorId: LOCAL_MCP_CONNECTOR_ID,
      resourceId: resourceId(item),
      toolName: tool.name,
      catalogGroup: item.server.name,
    },
  };
}

/**
 * Approval rules match this name. The id changes with each approved launch, so a rule never passes
 * to another command. It joins the server's name without a separator, so a server called "search"
 * cannot make its tools read as searches.
 */
function localMcpToolName(item: Listed, tool: string): string {
  const label = item.server.name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 24);
  const suffix = createHash("sha256").update(resourceId(item)).digest("hex").slice(0, 8);
  return `localmcp__${label}0${suffix}__${tool}`;
}
