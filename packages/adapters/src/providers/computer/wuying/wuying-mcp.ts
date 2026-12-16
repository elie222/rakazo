import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { deadlineSignal, isRetryableError, retry, withAbort } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { isUnreachableHost } from "../../../integrations/connector-source.js";
import { McpSession } from "../../../mcp/mcp-transport.js";
import { WUYING_MCP_URL } from "./wuying-computer.js";
import { callWuyingDesktopTool, RECONNECTABLE_TOOLS, SYSTEM_TOOLS } from "./wuying-gateway.js";
import type { WuyingControlPlane } from "./wuying-openapi.js";
import type { WuyingPlatform } from "./wuying-platform.js";
import { linuxDesktop, windowsDesktop } from "./wuying-platform.js";

/** A token issued a second ago is still unknown to part of the gateway. */
const NEW_TOKEN_CONNECT_RETRIES = 2;
const GATEWAY_RECONNECT_MS = 500;
/** How long a refused connection is retried. Nothing reached the desktop, so retrying is safe. */
const GATEWAY_CONNECT_WAIT_MS = 10_000;
/**
 * How long work that every caller shares may take, whatever the caller that began it allows.
 * Longer than any caller waits: a desktop that was just powered on takes minutes to answer.
 */
export const SHARED_WORK_TIMEOUT_MS = 300_000;
function gatewayCanReconnect(error: unknown) {
  if (error instanceof StreamableHTTPError)
    return error.code === 404 || isRetryableError({ status: error.code });
  if (error instanceof McpError)
    return error.code === ErrorCode.ConnectionClosed || error.code === ErrorCode.RequestTimeout;
  // A connection that could not be made, or was dropped, comes as the guarded fetch's own errors.
  return error instanceof TypeError || isUnreachableHost(error);
}

/** The gateway refused the token: a newer one replaced it, or it ran out. */
function gatewayRefusedToken(error: unknown) {
  return error instanceof StreamableHTTPError && error.code === 401;
}

/** Why no token could be had. The control plane's own errors are safe to show as they are. */
class GatewayTokenUnavailable {
  constructor(readonly reason: unknown) {}
}

/** A tool the gateway ran and refused, with the gateway's error code such as `not_found`. */
export class WuyingToolError extends Error {
  constructor(
    readonly tool: string,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "WuyingToolError";
  }
}

export interface WuyingToolResult {
  data: unknown;
  images: { data: string; mimeType: string }[];
}

/** Calls one native system tool on the desktop, such as `process_exec` or `screen_capture`. */
export interface WuyingDesktopTools {
  close?(): void;
  call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<WuyingToolResult>;
}

/** What the gateway's answer to one tool call means: the tool's data, or a refusal. */
export function wuyingToolResult(tool: string, result: CallToolResult): WuyingToolResult {
  const content = Array.isArray(result.content) ? result.content : [];
  const structured = result.structuredContent as
    | { data?: unknown; error?: { code?: string; message?: string } }
    | undefined;
  // The gateway marks a command that exited non-zero or ran out of time as an error. The command
  // still ran, and its output and exit code are the answer.
  const ran =
    tool === "process_exec" &&
    !structured?.error &&
    typeof (structured?.data as { status?: unknown } | undefined)?.status === "string";
  if (structured?.error || (result.isError && !ran)) {
    // Transport and gateway errors can echo the bearer token. Preserve only the error
    // kinds that say whether a file or folder is there, never an untrusted message or body.
    const kind = structured?.error?.code;
    const code = kind === "not_found" || kind === "conflict" ? kind : undefined;
    throw new WuyingToolError(tool, code, `${tool} failed`);
  }
  return {
    data: structured?.data ?? parseData(content),
    images: content.flatMap((item) =>
      item.type === "image" ? [{ data: item.data, mimeType: item.mimeType }] : [],
    ),
  };
}

/** The gateway a desktop's tools are called through, with the token each session signs in with. */
export function wuyingGateway(
  options: { desktopId: string; endUserId: string; mcpUrl?: string; mcpToken?: string },
  control: Pick<WuyingControlPlane, "gatewayToken">,
) {
  const { mcpUrl, mcpToken } = options;
  if (Boolean(mcpUrl) !== Boolean(mcpToken))
    throw new Error("Incomplete MCP gateway configuration");
  return mcpUrl && mcpToken
    ? new WuyingMcpTools({
        url: mcpUrl,
        token: mcpToken,
        // A fixed token may also belong to the public gateway. Private gateways serve tools directly.
        desktopId:
          new URL(mcpUrl).href.replace(/\/$/, "") === WUYING_MCP_URL
            ? options.desktopId
            : undefined,
      })
    : new WuyingMcpTools({
        url: WUYING_MCP_URL,
        token: (signal) => control.gatewayToken(options.desktopId, options.endUserId, signal),
        desktopId: options.desktopId,
      });
}

interface GatewayConnection {
  session: McpSession;
  connecting?: Promise<void>;
  renewAt?: number;
  calls: number;
}

/** One MCP session to the desktop's gateway, opened on first use and reopened after a failure. */
export class WuyingMcpTools implements WuyingDesktopTools {
  private connection?: GatewayConnection;

  constructor(
    private readonly options: {
      url: string;
      /**
       * A fixed token, or where to ask for the current one each time a session opens, so a
       * session never starts on a token that ran out.
       */
      token: string | ((signal: AbortSignal) => Promise<{ token: string; renewAt?: number }>);
      /** Set for Wuying's gateway, which is told the desktop with every call. */
      desktopId?: string;
    },
  ) {}

  async call(tool: string, args: Record<string, unknown>, signal: AbortSignal) {
    const started = performance.now();
    try {
      return wuyingToolResult(tool, await this.request(tool, args, signal));
    } finally {
      // Each call is seconds through the gateway, so a slow start is read off these.
      getLogger().debug("wuying.tool_call", {
        tool,
        durationMs: Math.round(performance.now() - started),
      });
    }
  }

  private async request(tool: string, args: Record<string, unknown>, signal: AbortSignal) {
    const started = Date.now();
    let attempt = 0;
    let canRetry = false;
    return retry(
      async () => {
        canRetry = false;
        signal.throwIfAborted();
        const connection = this.connect();
        connection.calls += 1;
        let connected = false;
        try {
          if (connection.connecting) await withAbort(connection.connecting, signal);
          signal.throwIfAborted();
          connected = true;
          return await this.callTool(connection.session, tool, args, signal);
        } catch (error) {
          if (error instanceof GatewayTokenUnavailable) throw error.reason;
          // A refused token reached nothing on the desktop, so any call is safe to send again
          // on a session opened with the current token. A fixed token stays refused.
          const refused = typeof this.options.token !== "string" && gatewayRefusedToken(error);
          const broken = refused || gatewayCanReconnect(error);
          if (connected && broken && this.connection === connection) this.connection = undefined;
          signal.throwIfAborted();
          canRetry =
            broken &&
            (connected
              ? attempt === 0 && (refused || RECONNECTABLE_TOOLS.has(tool))
              : refused
                ? attempt < NEW_TOKEN_CONNECT_RETRIES
                : Date.now() - started < GATEWAY_CONNECT_WAIT_MS);
          throw new SandboxUnresponsiveError(
            connected
              ? `The computer did not answer ${tool}`
              : "The computer gateway could not be reached",
          );
        } finally {
          connection.calls -= 1;
          this.closeIfUnused(connection);
        }
      },
      {
        signal,
        attempts: 6,
        retryable: () => canRetry,
        onRetry: () => {
          attempt++;
        },
        // Another call may already have replaced the failed connection.
        delayMs: (n) => (this.connection ? 0 : Math.min(GATEWAY_RECONNECT_MS * 2 ** n, 4_000)),
      },
    );
  }

  private async callTool(
    session: McpSession,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    const name = `${SYSTEM_TOOLS}${tool}`;
    const { desktopId } = this.options;
    if (!desktopId) return session.callTool(name, args, { signal });
    return callWuyingDesktopTool(
      (gatewayTool, sent, requestSignal) =>
        session.callTool(gatewayTool, sent, { signal: requestSignal }),
      desktopId,
      name,
      args,
      signal,
      session,
    );
  }

  /** Detach first. An unrelated command already on this session may still have a result to deliver. */
  close() {
    const connection = this.connection;
    this.connection = undefined;
    if (connection) this.closeIfUnused(connection);
  }

  private closeIfUnused(connection: GatewayConnection) {
    if (this.connection !== connection && !connection.connecting && !connection.calls)
      void bestEffort("close the retired gateway session", connection.session.close());
  }

  private connect() {
    const current = this.connection;
    if (current && !current.connecting) {
      // Rotate a due token only between calls. A transport closed by the server is unusable now.
      const due = current.renewAt !== undefined && Date.now() >= current.renewAt;
      if (!current.session.open || (due && !current.calls)) this.close();
    }
    if (this.connection) return this.connection;
    const connection: GatewayConnection = {
      session: new McpSession({ name: "rakazo-wuying" }),
      calls: 0,
    };
    this.connection = connection;
    connection.connecting = this.open(connection);
    connection.connecting.then(
      () => {
        connection.connecting = undefined;
        this.closeIfUnused(connection);
      },
      () => {
        // connectRemote releases its own transport after a failed handshake.
        if (this.connection === connection) this.connection = undefined;
      },
    );
    return connection;
  }

  private async open(connection: GatewayConnection) {
    // A caller with seconds to spare must not fail the others waiting on this handshake.
    const signal = deadlineSignal(SHARED_WORK_TIMEOUT_MS);
    const source = this.options.token;
    const { token, renewAt } =
      typeof source === "string"
        ? { token: source }
        : await source(signal).catch((reason: unknown) => {
            throw new GatewayTokenUnavailable(reason);
          });
    connection.renewAt = renewAt;
    await connection.session.connectRemote({
      url: this.options.url,
      headerPolicy: { headers: { Authorization: `Bearer ${token}` } },
      signal,
    });
  }
}

/**
 * Which OS the desktop runs, from the home folder its gateway reports: Windows sets USERPROFILE
 * to a drive path, Linux sets HOME to an absolute one.
 */
export async function detectWuyingPlatform(
  tools: WuyingDesktopTools,
  signal: AbortSignal,
): Promise<WuyingPlatform> {
  // A variable that is not set comes back with no value.
  const variable = async (name: string) => {
    const { data } = await tools.call("env_get", { name }, signal);
    const value = (data as { value?: unknown } | undefined)?.value;
    return typeof value === "string" ? value : "";
  };
  const profile = await variable("USERPROFILE");
  if (/^[A-Za-z]:\\/.test(profile)) return windowsDesktop(profile.replace(/\\+$/, ""));
  // Asked together: through Wuying's gateway each question takes seconds.
  const [home, shell] = await Promise.all([variable("HOME"), variable("SHELL")]);
  if (home.startsWith("/")) {
    return linuxDesktop(home.replace(/\/+$/, ""), shell.startsWith("/") ? shell : "/bin/sh");
  }
  throw new Error("The computer has no home folder");
}

function parseData(content: CallToolResult["content"]): unknown {
  const text = content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
  try {
    return (JSON.parse(text) as { data?: unknown }).data;
  } catch {
    return undefined;
  }
}
