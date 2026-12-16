import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { retry, withAbort } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

type McpServerToolCall = (
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<CallToolResult>;

/**
 * Wuying's MCP gateway. It serves no desktop tool itself: one tool of its own runs a tool on a
 * desktop the token covers, and another lists that desktop's tools.
 */
const WUYING_GATEWAY_CALL = "call_resource_tool";
/**
 * Now and then the gateway cannot reach the desktop for a moment and says to try again shortly.
 * Seen in production, such a moment can outlast one second, so a safe call gets two more tries.
 */
const GATEWAY_REFUSAL_RETRY_MS = [1_000, 3_000];
/**
 * A desktop's MCP service runs inside MindCenter, which a new desktop only starts by itself
 * after its first run, and which can stop. The gateway then refuses every desktop tool, by name
 * on a desktop never used, and says to look to its own tools: one of them checks the service
 * and asks the desktop to start MindCenter when it is not running.
 */
const SERVICE_NOT_REGISTERED = "MCP_ENDPOINT_NOT_REGISTERED";
const WUYING_GATEWAY_RESOURCES = "list_authorised_resources";
const WUYING_GATEWAY_CONTROL = "call_control_tool";
const START_SERVICE_TOOL = "wuying-manage-tool__run_mcp_check_command";
/** Asked this way the service answered within 10 to 60 seconds; the waits add up to 90. */
const SERVICE_START_WAIT_MS = [5_000, 5_000, 10_000, 10_000, 15_000, 15_000, 30_000];
/** The tool namespace the desktop's MCP gateway serves its native system tools under. */
export const SYSTEM_TOOLS = "wuying-system-tool__";
// Only reads can be replayed after a lost response; commands and input may have already run.
export const RECONNECTABLE_TOOLS = new Set([
  "env_get",
  "fs_info",
  "fs_list",
  "fs_read",
  "screen_capture",
  "cursor_position",
  "window_active",
  "window_list",
]);

/** The gateway's own refusal of a call; a desktop tool's failure comes with structured content. */
function confirmationToken(result: CallToolResult) {
  const data = result.structuredContent;
  if (data?.confirmation_required !== true) return;
  if (result.isError || typeof data.confirm_token !== "string" || !data.confirm_token.trim())
    throw new Error("Invalid gateway confirmation");
  return data.confirm_token;
}

function refusedByGateway(result: CallToolResult) {
  return result.isError === true && result.structuredContent == null;
}

/** The gateway refused by name: the desktop's MCP service was never registered. */
function serviceNotRunning(result: CallToolResult) {
  return (
    refusedByGateway(result) &&
    result.content.some(
      (block) => block.type === "text" && block.text.includes(SERVICE_NOT_REGISTERED),
    )
  );
}

/** Still waiting for a desktop's MCP service after asking for it to start. */
class ServiceNotRunning extends Error {}

interface ServiceStart {
  request: Promise<boolean>;
  controller: AbortController;
  waiters: number;
}

// A settings probe can close its transport while another session still uses the same desktop.
// Share a start only among callers using the same connection and desktop.
const startingServices = new WeakMap<object, Map<string, ServiceStart>>();

async function startDesktopService(
  session: object,
  gateway: McpServerToolCall,
  desktopId: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  let starts = startingServices.get(session);
  if (!starts) {
    starts = new Map();
    startingServices.set(session, starts);
  }
  let start = starts.get(desktopId);
  if (!start) {
    const controller = new AbortController();
    const request = requestDesktopService(gateway, desktopId, controller.signal);
    start = { request, controller, waiters: 0 };
    starts.set(desktopId, start);
  }
  // A short-lived preview and a command can be waiting for the same startup.
  start.waiters += 1;
  try {
    return await (signal ? withAbort(start.request, signal) : start.request);
  } finally {
    start.waiters -= 1;
    if (start.waiters === 0) {
      starts.delete(desktopId);
      if (signal?.aborted) start.controller.abort();
    }
  }
}

/** Asks the gateway to start the desktop's MCP service. False when it could not be asked. */
async function requestDesktopService(
  gateway: McpServerToolCall,
  desktopId: string,
  signal: AbortSignal,
) {
  // The start is asked for by region, which only the gateway's own list of desktops says.
  const listed = await gateway(WUYING_GATEWAY_RESOURCES, {}, signal);
  const resources = (listed.structuredContent as { resources?: unknown } | undefined)?.resources;
  const region = Array.isArray(resources)
    ? resources.find((resource) => resource?.resource_id === desktopId)?.region_id
    : undefined;
  if (typeof region !== "string") return false;
  signal.throwIfAborted();
  const call = { tool: START_SERVICE_TOOL, args: { desktop_id: desktopId, region_id: region } };
  const asked = await gateway(WUYING_GATEWAY_CONTROL, call, signal);
  signal.throwIfAborted();
  const token = confirmationToken(asked);
  const answer = token
    ? await gateway(WUYING_GATEWAY_CONTROL, { ...call, confirm_token: token }, signal)
    : asked;
  return answer.isError !== true;
}

/**
 * Runs a call and, when the gateway keeps refusing it before anything ran on the desktop, has
 * the desktop's MCP service checked and started, then sends the call again until it answers.
 * `unstarted` says whether the last answer was such a refusal.
 */
async function onceItsServiceRuns(
  session: object,
  gateway: McpServerToolCall,
  desktopId: string,
  tool: string,
  call: () => Promise<CallToolResult>,
  unstarted: () => boolean,
  signal?: AbortSignal,
) {
  const first = await call();
  if (!unstarted()) return first;
  const requested = await startDesktopService(session, gateway, desktopId, signal);
  getLogger().warn("wuying.desktop_service_check", { tool, requested });
  if (!requested) return first;
  let last = first;
  return retry(
    async () => {
      last = await call();
      if (unstarted()) throw new ServiceNotRunning();
      return last;
    },
    {
      attempts: SERVICE_START_WAIT_MS.length + 1,
      delayMs: SERVICE_START_WAIT_MS,
      retryable: (error) => error instanceof ServiceNotRunning,
      signal,
    },
  ).catch((error: unknown) => {
    // A service that never came up leaves the gateway's refusal as the answer.
    if (error instanceof ServiceNotRunning) return last;
    throw error;
  });
}

/** A refusal by the gateway of a call that is safe to send again. */
class GatewayRefusal extends Error {
  constructor(readonly step: "ask" | "confirm") {
    super("The gateway refused the call");
  }
}

/** Sends a call the gateway may refuse for a moment again, and answers with what it said. */
async function askingAgain(
  tool: string,
  once: () => Promise<CallToolResult>,
  answer: () => CallToolResult | undefined,
  signal?: AbortSignal,
) {
  // Only what was refused and where: the gateway's own words can name the desktop's account.
  const refused = (error: GatewayRefusal, attempt: number, outcome: "retried" | "given up") =>
    getLogger().warn("wuying.gateway_refused", { tool, step: error.step, attempt, outcome });
  return retry(once, {
    attempts: GATEWAY_REFUSAL_RETRY_MS.length + 1,
    delayMs: GATEWAY_REFUSAL_RETRY_MS,
    retryable: (error) => error instanceof GatewayRefusal,
    onRetry: (error, attempt) => {
      if (error instanceof GatewayRefusal) refused(error, attempt + 1, "retried");
    },
    signal,
  }).catch((error: unknown) => {
    // A refusal that repeats is the answer.
    const last = answer();
    if (error instanceof GatewayRefusal && last) {
      refused(error, GATEWAY_REFUSAL_RETRY_MS.length + 1, "given up");
      return last;
    }
    throw error;
  });
}

/**
 * Runs one desktop tool, by the name the gateway lists it under. The gateway treats every
 * desktop tool as one to confirm: the first call runs nothing and answers with a token that
 * works once, and the same call sent with it runs the tool.
 */
export function callWuyingDesktopTool(
  gateway: McpServerToolCall,
  desktopId: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  session: object = gateway,
): Promise<CallToolResult> {
  const call = { resource_id: desktopId, tool: name, args };
  const read =
    name.startsWith(SYSTEM_TOOLS) && RECONNECTABLE_TOOLS.has(name.slice(SYSTEM_TOOLS.length));
  let answer: CallToolResult | undefined;
  let unstarted = false;
  const once = async () => {
    const asked = await gateway(WUYING_GATEWAY_CALL, call, signal);
    const token = confirmationToken(asked);
    answer = asked;
    // Nothing has run before the confirmation, so any call the gateway refuses there may be
    // asked again. Once confirmed, only a read may: a command or input may have run.
    unstarted = refusedByGateway(asked);
    // A service the gateway says is not registered will not be in a second either.
    if (serviceNotRunning(asked)) return asked;
    if (unstarted) throw new GatewayRefusal("ask");
    if (token) {
      signal?.throwIfAborted();
      answer = await gateway(WUYING_GATEWAY_CALL, { ...call, confirm_token: token }, signal);
      if (refusedByGateway(answer) && read) throw new GatewayRefusal("confirm");
    }
    return answer;
  };
  return onceItsServiceRuns(
    session,
    gateway,
    desktopId,
    name,
    () => askingAgain(name, once, () => answer, signal),
    () => unstarted,
    signal,
  );
}
