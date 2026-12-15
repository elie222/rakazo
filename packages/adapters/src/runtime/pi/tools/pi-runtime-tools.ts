import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntimeEvent,
  AgentToolCompletion,
  AgentToolExecutionResult,
  ConnectorTool,
  ModelCallObserver,
} from "@rakazo/adapter-kit";
import { FLEET_TOOL_NAMES } from "@rakazo/contracts";
import { batchActions, humanizeToolName, redactSecrets, SKILL_MANAGE_ACTIONS } from "@rakazo/core";
import { MAX_APPROVAL_DETAIL_LENGTH } from "../../../approvals/approval-ask.js";
import {
  isInternalAgentToolResult,
  isInternalTermination,
  isTerminatingReplyResult,
  isToolPauseResult,
} from "../../../approvals/approval-effect.js";
import type { FinishedShellCommand } from "../../../computers/sandbox/shell-command-stream.js";
import { liftMcpResultImages } from "../../../mcp/mcp-result-images.js";
import { isVerbatimMcpResult } from "../../../mcp/verbatim-mcp-result.js";
import { WRAP_UP_SKIPPED_TOOL_RESULT } from "../../../runs/assembly/continuation.prompt.js";
import { NO_RESPONSE } from "../../../runs/assembly/silent-reply.js";
import { providerToolCallId } from "../../../runs/turn/tool-call-ids.js";
import { toolResultError } from "../../../runs/turn/tool-result-error.js";
import { settleMsArg, textContentArg } from "../../../runs/turn/tool-text.js";
import {
  connectionIdArgument,
  credentialArgument,
  loginFieldLabelsArgument,
  oneTimeCodeArgument,
} from "../../../secrets/bot-secrets.js";
import { FIND_TOOL, USE_TOOL } from "../../../tools/builtin.tool-definition.js";
import { findTools, partitionTools } from "../../../tools/builtin-tool-bridge.js";
import { CATALOG_EXECUTE } from "../../../tools/lazy-tool-catalog.js";
import { SCHEDULE_TOOL_NAMES } from "../../../tools/schedule-tools.js";
import { positiveIntegerArg } from "../../../tools/workspace-file-tools.js";
import { VERBATIM_TOOL_RESULTS } from "../../context/runtime-context.js";
import { ToolResultRecovery } from "../../context/tool-result-recovery.js";
import {
  READ_TOOL_RESULT,
  readToolResult,
} from "../../context/tool-result-recovery.tool-definition.js";
import type { PiAgentRuntimeOptions } from "../pi-runtime.js";
import { sanitizeSensitiveText } from "../pi-runtime-errors.js";
import { clipToolResultText } from "../pi-runtime-limits.js";
import type { RuntimeModelTarget } from "../pi-runtime-models.js";
import { recordPiTelemetryContent, withPiTelemetrySpan } from "../usage/pi-telemetry.js";
import { COMPUTER_MODE_TOOLS } from "./pi-runtime-computer-mode.js";
import { parametersFor, prepareFleetArguments } from "./pi-runtime-tool-parameters.js";
import { boundAgentToolResult, serializeToolResult } from "./pi-runtime-tool-result.js";
import { useToolAgentTool } from "./pi-runtime-use-tool.js";
import {
  TOOL_CALL_BUDGET_SKIPPED,
  toolCallBudgetRefusal,
  toolCallBudgetWarning,
} from "./tool-call-budget.prompt.js";

export interface ToolCallBudget {
  count: number;
  exceeded: boolean;
  limit: number;
  inFlight: number;
  /** Calls refused past the limit while the model still has its reply to give. */
  refused?: number;
  /** The model response that made the first refused call. */
  refusedInResponse?: number;
}
/** Calls left in the budget when results start telling the model to wrap up. */
const TOOL_CALL_BUDGET_WARNING_AT = 3;
/** Refused calls allowed within that one response before the turn stops anyway. */
const TOOL_CALL_BUDGET_MAX_REFUSALS = 5;
// Optional fuse kept in memory across a pause; a turn resumed elsewhere starts from its saved count.
const toolCallBudgetsByRun = new Map<string, ToolCallBudget>();

// Pi forwards these names to OpenAI Responses, whose function-name contract is
// ^[a-zA-Z0-9_-]+$ with a maximum length of 64 characters.
const AGENT_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_AGENT_TOOL_NAME_LENGTH = 64;
const FALLBACK_AGENT_TOOL_NAME = "connector_tool";

/** Optional self-host fuse. Unset, empty, or 0 means unlimited (default); anything else must be a whole number. */
export function maxToolCallsPerTurn(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MAX_TOOL_CALLS_PER_TURN?.trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new Error(
      `MAX_TOOL_CALLS_PER_TURN must be a whole number of 0 or more (0 or unset means unlimited), got "${raw}"`,
    );
  return Number(raw);
}

export function toAgentTools(toolDefs: readonly ConnectorTool[], host: ToolHost): AgentTool[] {
  const { listed, deferred } = partitionTools(toolDefs);
  if (listed.some((tool) => tool.route))
    host.toolResultRecovery = new ToolResultRecovery(host.request.secrets);
  const named = namedAgentTools(listed);
  const listedByExposedName = named.map(({ tool, name }) => ({ ...tool, name }));
  const tools = named.map(({ tool, name }) =>
    toAgentTool(tool, host, name, { deferred, listed: listedByExposedName }),
  );
  if (!listed.some((tool) => tool.name === USE_TOOL && !tool.route)) return tools;
  const runnable = new Map(
    [...tools, ...deferred.map((tool) => toAgentTool(tool, host, tool.name, { viaUseTool: true }))]
      .filter((tool) => ![FIND_TOOL, USE_TOOL, READ_TOOL_RESULT].includes(tool.name))
      .map((tool) => [tool.name, tool]),
  );
  // A connector's held-back tools run through its catalog, as find_tool found them.
  const catalogRunners = new Map(
    named.flatMap(({ tool, name }) =>
      tool.route && !tool.route.resourceId && tool.route.toolName === CATALOG_EXECUTE
        ? [[tool.route.connectorId, toAgentTool(tool, host, name, { viaUseTool: true })] as const]
        : [],
    ),
  );
  return tools.map((tool) =>
    tool.name === USE_TOOL ? useToolAgentTool(tool, runnable, catalogRunners, host) : tool,
  );
}

/** Tools that can change the page a sibling page action would type into. */
const PAGE_CHANGING_TOOL_NAMES = new Set([
  "computer_act",
  "open_path",
  "launch_app",
  "browser_navigate",
  "browser_act",
]);

/** Each tool's definition under the name the model calls it, as toAgentTools exposes it. */
export function agentToolDefinitions(toolDefs: readonly ConnectorTool[]) {
  const { listed, deferred } = partitionTools(toolDefs);
  return new Map([
    ...deferred.map((tool) => [tool.name, tool] as const),
    ...namedAgentTools(listed).map(({ tool, name }) => [name, tool] as const),
  ]);
}

/** Shared canonical mapping for checkpoint validation and runtime exposure. */
export function namedAgentTools(toolDefs: readonly ConnectorTool[]) {
  // Registration order is incidental. Canonicalize before allocating collision suffixes
  // so both provider-visible names and JSON schema serialization stay stable.
  const canonicalJson = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalJson);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, canonicalJson(item)]),
      );
    }
    return value;
  };
  const ordered = toolDefs
    .map((tool) => ({
      tool: {
        ...tool,
        inputSchema: canonicalJson(tool.inputSchema) as Record<string, unknown>,
      },
      key: JSON.stringify(canonicalJson(tool)),
    }))
    .sort((a, b) =>
      a.tool.name < b.tool.name
        ? -1
        : a.tool.name > b.tool.name
          ? 1
          : a.key < b.key
            ? -1
            : a.key > b.key
              ? 1
              : 0,
    )
    .map(({ tool }) => tool);
  // The notice must name the local reader even if a connector claims that name.
  if (toolDefs.some((tool) => tool.route)) ordered.unshift(readToolResult);
  const names = normalizeAgentToolNames(ordered);
  return ordered.map((tool, index) => ({ tool, name: names[index]! }));
}

/**
 * Normalize connector names only at the boundary where they are exposed to Pi.
 * Connector execution continues to use the original name captured by toAgentTool.
 */
export function normalizeAgentToolName(name: string): string {
  if (isProviderSafeAgentToolName(name)) return name;
  const normalized = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (normalized || FALLBACK_AGENT_TOOL_NAME).slice(0, MAX_AGENT_TOOL_NAME_LENGTH);
}

const ACTIVITY_DETAIL_LIMIT = 90;

const MAX_STEP_ACTIONS = 3;
const STEP_ACTION_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * What a call's steps show: the actions a batch runs, else the tool's label. Empty when neither
 * applies, so callers fall back to the tool name.
 */
export function connectorStepNames(tool: ConnectorTool | undefined, args: unknown): string[] {
  const actions = batchStepActions(tool, args);
  if (actions.length > 0) return actions;
  return tool?.label ? [tool.label] : [];
}

/** The model writes these names, so show only a few that look like tool names. */
function batchStepActions(tool: ConnectorTool | undefined, args: unknown): string[] {
  if (!tool?.batch) return [];
  const { actions, complete } = batchActions(tool.batch, args);
  if (!complete || actions.length > MAX_STEP_ACTIONS) return [];
  if (!actions.every((action) => STEP_ACTION_NAME.test(action))) return [];
  return actions.map(humanizeToolName);
}

const skillManageActions: ReadonlySet<string> = new Set(SKILL_MANAGE_ACTIONS);

/** One human-readable line describing a tool call, shown live in the thread. */
export function describeToolActivity(
  toolName: string,
  args: unknown,
  findTool?: (name: string) => ConnectorTool | undefined,
): string {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (toolName === USE_TOOL)
    return describeToolActivity(String(record.name), record.arguments, findTool);
  const tool = findTool?.(toolName);
  const actions = batchStepActions(tool, args);
  if (actions.length > 0) return `Using ${actions.join(", ")}`;
  if (tool?.label) return tool.label;
  if (toolName === FIND_TOOL) return "Finding a tool";
  const detail = (value: unknown): string => {
    const text = sanitizeSensitiveText(String(value ?? ""))
      .replaceAll(/\s+/g, " ")
      .trim();
    return clipToolResultText(text, ACTIVITY_DETAIL_LIMIT);
  };
  if (toolName === "shell") return `Running: ${detail(record.command)}`;
  if (toolName === "user_computer_shell")
    return `Running on your computer: ${detail(record.command)}`;
  if (toolName === "user_computer_observe") return `Looking at ${detail(record.app)}`;
  if (toolName === "user_computer_act") return `Using ${detail(record.app)}`;
  if (toolName === "read_file") return `Reading ${detail(record.path)}`;
  if (toolName === "write_file") return `Writing ${detail(record.path)}`;
  if (toolName === "list_files") return `Listing ${detail(record.path ?? ".")}`;
  if (toolName === "attach_file")
    return record.screenshot === true
      ? "Attaching a screenshot"
      : `Attaching ${detail(record.path)}`;
  if (toolName === "open_path") return `Opening ${detail(record.path)}`;
  if (toolName === "render_plot") return "Rendering a chart";
  if (toolName === "show_products") return "Showing products";
  if (toolName === "save_page") {
    if (record.help === true) return "Reading the page kit reference";
    return record.list === true ? "Checking your pages" : "Writing the page code";
  }
  if (toolName === "add_mcp_server") return `Connecting MCP server: ${detail(record.name)}`;
  if (toolName === "remove_mcp_server") return `Removing MCP server: ${detail(record.name)}`;
  if (toolName === "computer_observe") return "Looking at the screen";
  if (toolName === "browser_navigate")
    return `Opening page: ${detail(redactActivityUrl(record.url))}`;
  if (toolName === "browser_snapshot") return "Reading the page";
  if (toolName === "browser_act") return "Using the page";
  if (toolName === "computer_act") return "Operating the computer";
  if (toolName === "run_subagent") return `Delegating to helper: ${detail(record.name)}`;
  if (toolName === "create_space") return `Creating space: ${detail(record.name)}`;
  if (toolName === "list_fleet") return "Checking your bots";
  if (toolName === "create_group") return `Creating group: ${detail(record.name)}`;
  if (toolName === "update_group")
    return `Updating group: ${detail(record.group_name ?? record.name)}`;
  if (toolName === "organize_bot") return "Organizing the sidebar";
  if (toolName === "set_child_instructions") return "Rewriting a bot's instructions";
  if (toolName === "set_child_bot_model") return "Setting a bot's model";
  if (toolName === "create_child_routine") return `Scheduling routine: ${detail(record.name)}`;
  if (toolName === "remember") return "Saving a note to memory";
  if (toolName === "read_memory_archive")
    return record.query ? "Searching memory archive" : "Reading memory archive";
  if (toolName === "delete_shared_memory") return `Deleting shared memory: ${detail(record.path)}`;
  if (toolName === "suggest_team_learning") return "Suggesting a team learning";
  if (toolName === "web_search") return `Searching the web: ${detail(record.query)}`;
  if (toolName === "web_fetch") return `Reading page: ${detail(redactActivityUrl(record.url))}`;
  if (toolName === "service_call") return `Using service: ${detail(record.service)}`;
  if (toolName === "skill_read")
    return record.file
      ? `Reading ${detail(record.file)} from ${detail(record.name)}`
      : `Reading skill: ${detail(record.name)}`;
  if (toolName === "skills_list") return "Listing skills";
  if (toolName === "skill_delete")
    return `Deleting skill: ${detail(record.name ?? record.skillId)}`;
  if (toolName === "skill_manage") {
    const operations = Array.isArray(record.operations) ? record.operations : [];
    const first = operations[0];
    const name =
      first && typeof first === "object" ? (first as { name?: unknown }).name : undefined;
    const actions = [
      ...new Set(
        operations
          .map((operation) =>
            operation && typeof operation === "object"
              ? (operation as { action?: unknown }).action
              : undefined,
          )
          // Only known actions: the activity is recorded before the call is validated.
          .filter(
            (action): action is string =>
              typeof action === "string" && skillManageActions.has(action),
          ),
      ),
    ];
    // One name describes the batch only when it holds one action on one skill.
    if (operations.length > 1) {
      const kinds = actions.length ? ` (${actions.join(", ")})` : "";
      return `Updating skills: ${operations.length} operations${kinds}`;
    }
    if (actions[0] === "create") return `Creating skill: ${detail(name ?? "skill")}`;
    return `Updating skill: ${detail(name ?? "skill")}`;
  }
  const mcp = toolName.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) return `Using ${mcp[1]}: ${mcp[2]}`;
  return `Using ${toolName}`;
}

/**
 * Existing valid names are reserved first so sanitizing a connector cannot
 * rename or shadow a builtin tool with the same valid name.
 */
export function normalizeAgentToolNames(tools: readonly ConnectorTool[]): string[] {
  const reservedValidNames = new Set(
    tools.filter((tool) => isProviderSafeAgentToolName(tool.name)).map((tool) => tool.name),
  );
  const usedNames = new Set<string>();

  return tools.map((tool) => {
    const base = normalizeAgentToolName(tool.name);
    const originalIsValid = isProviderSafeAgentToolName(tool.name);
    let candidate = base;

    if (usedNames.has(candidate) || (!originalIsValid && reservedValidNames.has(candidate))) {
      candidate = withToolNameSuffix(base, stableToolNameHash(tool.name));
    }

    let suffix = 2;
    while (usedNames.has(candidate) || (!originalIsValid && reservedValidNames.has(candidate))) {
      candidate = withToolNameSuffix(base, `${stableToolNameHash(tool.name)}_${suffix}`);
      suffix += 1;
    }

    usedNames.add(candidate);
    return candidate;
  });
}

function isProviderSafeAgentToolName(name: string): boolean {
  return AGENT_TOOL_NAME_PATTERN.test(name) && name.length <= MAX_AGENT_TOOL_NAME_LENGTH;
}

function withToolNameSuffix(base: string, suffix: string): string {
  const suffixWithSeparator = `_${suffix}`;
  const prefixLength = Math.max(1, MAX_AGENT_TOOL_NAME_LENGTH - suffixWithSeparator.length);
  return `${base.slice(0, prefixLength)}${suffixWithSeparator}`;
}

function stableToolNameHash(name: string): string {
  let hash = 2166136261;
  for (const character of name) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Missing label/purpose must fail rather than filling Code/otp placeholders.
 * `credential` and `replace` must survive: the executor stores a submitted
 * value only when `credential` is present. Top-level destination fields and a
 * JSON string credential are folded into `credential` so they are not dropped.
 */
export function prepareRequestSecretArguments(raw: Record<string, unknown>) {
  const label = raw.label == null ? "" : String(raw.label);
  const purpose = raw.purpose == null ? "" : String(raw.purpose);
  if (!label.trim() || !purpose.trim()) {
    throw new Error(
      `request_secret requires a non-empty label and purpose (received: ${
        Object.keys(raw).sort().join(", ") || "no arguments"
      })`,
    );
  }
  const credential = credentialArgument(raw);
  const connectionId = connectionIdArgument(raw.connectionId);
  return {
    label,
    purpose,
    ...(connectionId ? { connectionId } : {}),
    ...(credential !== undefined ? { credential } : {}),
    ...(raw.oneTimeCode !== undefined ? { oneTimeCode: oneTimeCodeArgument(raw.oneTimeCode) } : {}),
    ...(raw.replace === true ? { replace: true } : {}),
    ...(raw.fields != null ? { fields: loginFieldLabelsArgument(raw.fields) } : {}),
  };
}

function asksToReviewContent(question: string): boolean {
  // Match confirmation of specific content without catching questions about how to create it.
  return /^(?:(?:should|shall|can|may) (?:i|we) |do you want me to |(?:can|would|will) you |please )?(?:send|post|publish|share|submit|approve|review) (?:this (?:draft|email|letter|message|reply|post|proposal|version)(?: now| as is)?|[^?]*\blike this)[?.!]*$/i.test(
    question.trim(),
  );
}

function toAgentTool(
  tool: ConnectorTool,
  host: ToolHost,
  exposedName: string,
  {
    deferred = [],
    listed = [],
    viaUseTool = false,
  }: { deferred?: ConnectorTool[]; listed?: ConnectorTool[]; viaUseTool?: boolean } = {},
): AgentTool {
  const agentTool: AgentTool = {
    name: exposedName,
    label: tool.name,
    description: tool.description,
    // Pi runs a turn's tool calls concurrently by default, so a batch that
    // creates a routine and lists routines can read the list before the row
    // exists. Pi runs the whole batch in order when any call in it is
    // sequential. Remember also needs this to avoid competing revision writes, request_secret
    // so a sibling request cannot start after one pauses for its card and share its answer, and the
    // page and desktop tools so a page action is gated against the page it will act on, never one
    // a sibling is about to change. A handoff passes on files and work its siblings may still write.
    ...(SCHEDULE_TOOL_NAMES.has(tool.name) ||
    tool.name === "remember" ||
    tool.name === "handoff_to_bot" ||
    tool.name === "request_secret" ||
    PAGE_CHANGING_TOOL_NAMES.has(tool.name)
      ? { executionMode: "sequential" as const }
      : {}),
    parameters: parametersFor(tool),
    prepareArguments: (args: unknown) => {
      const raw = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
      if (tool.name === "remember") {
        return {
          operations: raw.operations,
          ...(typeof raw.path === "string" && raw.path.trim() ? { path: raw.path } : {}),
          ...(raw.shared === true ? { shared: true } : {}),
        };
      }
      if (tool.name === "request_takeover") {
        return { reason: String(raw.reason ?? "I need you on the screen.") };
      }
      if (tool.name === "ask_user") {
        const options = Array.isArray(raw.options) ? raw.options.map(String) : raw.options;
        // The content the user is deciding about, shown on the card under the question;
        // redacted and capped here so recorded arguments never hold the raw value. A
        // non-string value is dropped, not passed through: Pi coerces numbers and
        // booleans to strings only after this point, past redaction, and a rejected
        // object would echo its raw value in the validation error the model sees.
        return {
          question: String(raw.question ?? "What should I use?"),
          ...(typeof raw.detail === "string" && raw.detail
            ? { detail: redactedAskUserDetail(raw.detail, host.request.secrets) }
            : {}),
          // Keep a missing/invalid options value as-is so schema minItems can reject it;
          // coercing to [] would look like a valid empty list upstream.
          options,
        };
      }
      if (tool.name === "request_secret") {
        return prepareRequestSecretArguments(raw);
      }
      if (tool.name === "write_file") {
        return {
          path: String(raw.path ?? "notes/result.txt"),
          content: textContentArg(raw.content, ""),
        };
      }
      if (tool.name === "computer_act") {
        return {
          actions: Array.isArray(raw.actions) ? raw.actions : [],
          observe: raw.observe == null ? true : Boolean(raw.observe),
          settle_ms: settleMsArg(raw.settle_ms),
        };
      }
      if (tool.name === "list_files") return { path: String(raw.path ?? "") };
      if (tool.name === "read_file") {
        const offset = positiveIntegerArg(raw.offset);
        const limit = positiveIntegerArg(raw.limit);
        return {
          path: String(raw.path ?? ""),
          // Values that are not positive integers are dropped so one bad
          // argument cannot fail the read; the executor revalidates.
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
      }
      if (tool.name === "open_path") {
        return { path: String(raw.path ?? "") };
      }
      if (tool.name === "launch_app") {
        return {
          application: String(raw.application ?? ""),
          uri: raw.uri ? String(raw.uri) : "",
        };
      }
      if (tool.name === "shell" || tool.name === "user_computer_shell") {
        return {
          command: String(raw.command ?? ""),
          ...(tool.name === "user_computer_shell" && raw.computerId !== undefined
            ? { computerId: raw.computerId }
            : {}),
          // The executor chooses the default: the bot's folder, or the user's home.
          ...(raw.cwd ? { cwd: String(raw.cwd) } : {}),
        };
      }
      if (tool.name === "run_subagent") {
        return {
          name: String(raw.name ?? "helper"),
          task: String(raw.task ?? ""),
          instructions: raw.instructions ? String(raw.instructions) : "",
          model_provider: String(raw.model_provider ?? ""),
          model_id: String(raw.model_id ?? ""),
        };
      }
      if (tool.name === "spawn_bot") {
        return {
          name: String(raw.name ?? ""),
          description: raw.description ? String(raw.description) : "",
          instructions: raw.instructions ? String(raw.instructions) : "",
          prompt: raw.prompt ? String(raw.prompt) : "",
          // Left out means Team; an empty string would fail the mode's enum.
          ...(raw.computer_mode ? { computer_mode: String(raw.computer_mode) } : {}),
        };
      }
      if (tool.name === "update_bot" || FLEET_TOOL_NAMES.some((name) => name === tool.name)) {
        return prepareFleetArguments(tool.name, raw);
      }
      if (tool.name === "create_space") {
        return { name: String(raw.name ?? "") };
      }
      if (tool.name === "archive_bot") {
        return {
          confirm_name: String(raw.confirm_name ?? raw.confirmName ?? ""),
          bot_id: raw.bot_id ? String(raw.bot_id) : raw.botId ? String(raw.botId) : "",
        };
      }
      return raw as never;
    },
    execute: async (toolCallId, params): Promise<AgentToolResult<unknown>> =>
      withPiTelemetrySpan(
        "pi.agent.tool",
        {
          "pi.agent.tool.name": tool.name,
        },
        async (span) => {
          host.signal.throwIfAborted();
          if (
            host.computerModeAllowed &&
            COMPUTER_MODE_TOOLS.has(tool.name) &&
            !host.computerModeAllowed()
          )
            throw new Error("Enter top-level computer mode before using computer tools");
          const args = (params ?? {}) as Record<string, unknown>;
          const keepToolResultWhole = (name: string, callArgs: Record<string, unknown>) =>
            VERBATIM_TOOL_RESULTS.has(name) ||
            isVerbatimMcpResult(name, callArgs, host.request.verbatimMcpServers);
          recordPiTelemetryContent(span, "pi.agent.tool.arguments", args);
          const rawCallId =
            providerToolCallId(host.providerToolCallIds, toolCallId) ||
            `${host.request.runId}:${tool.name}:${host.toolCallSeq.value++}`;
          // Backend idempotency includes the agent namespace; Pi wire IDs remain untouched.
          const executionId = JSON.stringify(["pi-tool", host.agentNamespace ?? "main", rawCallId]);
          // A sequential tail cannot start after its preceding call pauses.
          // This makes the saved sequential tail safe to resolve on resume.
          if (host.pausePending)
            return { content: [], details: { skipped: true }, terminate: true };
          await host.captureCheckpoint?.(toolCallId || rawCallId, executionId);
          if (host.pausePending)
            return { content: [], details: { skipped: true }, terminate: true };
          // Checked right before the count goes up, so calls running together cannot all pass.
          const wrapUpAfter = host.request.wrapUpAfterToolCalls;
          if (wrapUpAfter && host.toolCallBudget.count >= wrapUpAfter)
            return {
              content: [{ type: "text", text: WRAP_UP_SKIPPED_TOOL_RESULT }],
              details: { skipped: true },
            };
          if (!beginToolCall(host)) {
            const text = host.toolCallBudget.exceeded
              ? TOOL_CALL_BUDGET_SKIPPED
              : toolCallBudgetRefusal(host.toolCallBudget.limit);
            return { content: [{ type: "text", text }], details: { skipped: true } };
          }
          host.queue.push({
            type: "tool",
            name: tool.name,
            args,
            executionId,
            response: host.modelResponses,
            ...(viaUseTool ? { viaUseTool } : {}),
          });
          const startedAt = Date.now();
          let result: unknown;
          let failure: unknown;
          try {
            result = await (async () => {
              if (tool.name === READ_TOOL_RESULT && !tool.route && host.toolResultRecovery) {
                return {
                  content: [{ type: "text", text: host.toolResultRecovery.read(args) }],
                  details: undefined,
                };
              }
              if (tool.name === "request_takeover") {
                host.pausePending = true;
                host.queue.push({
                  type: "takeover",
                  ...(host.request.onCheckpoint ? { executionId } : {}),
                  reason: String(args.reason ?? "I need you on the screen."),
                });
                return {
                  content: [{ type: "text", text: "Takeover requested." }],
                  details: args,
                  terminate: true,
                };
              }
              if (tool.name === "ask_user") {
                const options = Array.isArray(args.options)
                  ? args.options.map((option) => String(option).trim())
                  : [];
                if (
                  options.length < 2 ||
                  options.length > 4 ||
                  options.some((option) => option.length === 0 || option.length > 80) ||
                  new Set(options).size !== options.length
                ) {
                  throw new Error("ask_user requires two to four unique, non-empty options");
                }
                if (typeof args.question !== "string" || args.question.trim().length === 0) {
                  // A blank question is a card nobody can answer, not a way to end quietly.
                  throw new Error(
                    `ask_user requires a question for the person. To finish without a message where staying silent is allowed, reply exactly ${NO_RESPONSE} instead.`,
                  );
                }
                // Schema filler such as "placeholder" with "x"/"y" pauses the run on a card
                // that asks nothing; a real question has more than one word or real choices.
                if (
                  !/\s/.test(args.question.trim()) &&
                  options.every((option) => option.length === 1)
                ) {
                  throw new Error(
                    "ask_user needs the actual question and choices for the person. If you do not need to ask, continue without it.",
                  );
                }
                if (
                  !(typeof args.detail === "string" && args.detail.trim()) &&
                  !host.hasNarrated?.() &&
                  asksToReviewContent(args.question)
                ) {
                  throw new Error(
                    "ask_user needs the full content you are asking the person to review. Include it in detail and call ask_user again.",
                  );
                }
                host.pausePending = true;
                host.queue.push({
                  type: "ask",
                  ...(host.request.onCheckpoint ? { executionId } : {}),
                  text: String(args.question ?? "What should I use?"),
                  ...(typeof args.detail === "string" && args.detail
                    ? { detail: args.detail }
                    : {}),
                  actions: options.map((label, index) => ({
                    id: `choice-${index + 1}`,
                    label,
                  })),
                });
                return {
                  content: [{ type: "text", text: "Waiting for the user's choice." }],
                  details: args,
                  terminate: true,
                };
              }
              if (tool.name === "request_secret") {
                if (host.request.executeTool) {
                  const result = await host.request.executeTool(tool.name, args, executionId);
                  if (isAgentToolExecutionResult(result)) {
                    if (isToolPauseResult(result)) host.pausePending = true;
                    return result;
                  }
                  return {
                    content: [
                      {
                        type: "text",
                        text: serializeToolResult(
                          result,
                          host.request.contextStrategy,
                          tool.name,
                          args,
                        ),
                      },
                    ],
                    details: result,
                  };
                }
                host.pausePending = true;
                return {
                  content: [{ type: "text", text: "Protected input requested." }],
                  details: args,
                  terminate: true,
                };
              }
              if (tool.name === FIND_TOOL) {
                // Outside computer mode, screen tools are reached by entering it, not by search.
                const findable =
                  host.computerModeAllowed && !host.computerModeAllowed()
                    ? deferred.filter((candidate) => !COMPUTER_MODE_TOOLS.has(candidate.name))
                    : deferred;
                const { hits, result } = await findTools(
                  { deferred: findable, listed, search: host.request.searchTools },
                  args,
                  host.request.unavailableToolReasons,
                );
                for (const hit of hits) {
                  if (!hit.connectorId) continue;
                  host.foundConnectorTools ??= new Map();
                  host.foundConnectorTools.set(hit.id, hit.connectorId);
                }
                return {
                  content: [{ type: "text", text: JSON.stringify(result) }],
                  details: result,
                };
              }
              if (host.request.executeTool) {
                const result = await host.request.executeTool(
                  tool.name,
                  args,
                  executionId,
                  tool.route,
                  {
                    onShellStillRunning: (completion) => {
                      host.pendingShells.push(completion);
                    },
                  },
                );
                const agentResult = isAgentToolExecutionResult(result);
                const recovery =
                  tool.route &&
                  !isInternalTermination(result) &&
                  toolResultError(agentResult ? result : { details: result }) === undefined
                    ? host.toolResultRecovery
                    : undefined;
                const offerRecovery =
                  recovery &&
                  ((text: string, shortening: boolean) => {
                    recovery.offer(toolCallId, text);
                    return shortening ? recovery.notice(toolCallId, text) : undefined;
                  });
                if (agentResult) {
                  if (isToolPauseResult(result)) host.pausePending = true;
                  return keepToolResultWhole(tool.name, args)
                    ? result
                    : boundAgentToolResult(result, offerRecovery);
                }
                const lifted = liftMcpResultImages(result);
                return {
                  content: [
                    {
                      type: "text",
                      text: serializeToolResult(
                        lifted.result,
                        host.request.contextStrategy,
                        tool.name,
                        args,
                        host.request.verbatimMcpServers,
                        offerRecovery,
                      ),
                    },
                    ...lifted.images,
                  ],
                  details: lifted.result,
                };
              }
              return {
                content: [
                  {
                    type: "text",
                    text: `${tool.name} is unavailable without an executor.`,
                  },
                ],
                details: { error: "no executor" },
              };
            })();
            const finished = keepToolResultWhole(tool.name, args)
              ? (result as AgentToolResult<unknown>)
              : boundAgentToolResult(result as AgentToolResult<unknown>);
            // Counted when the call finishes, so parallel siblings have taken their slots.
            const budgetWarning = host.steersBudgetWarning
              ? undefined
              : toolCallBudgetWarningFor(host.toolCallBudget);
            // A turn-ending or pausing result is shown to the user as is.
            return budgetWarning && !host.pausePending && !isTerminatingReplyResult(finished)
              ? {
                  ...finished,
                  content: [...finished.content, { type: "text", text: budgetWarning }],
                }
              : finished;
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            // Pi only terminates a parallel batch when every result terminates.
            // A single paused or turn-ending call must stop the turn before another
            // model request, or the next assistant message replaces its final reply.
            if (host.pausePending || isTerminatingReplyResult(result)) host.abortTurn?.();
            const details = (
              result as AgentToolResult<{ error?: unknown; isError?: unknown }> | undefined
            )?.details;
            const failed =
              failure !== undefined || details?.error != null || details?.isError === true;
            span?.setAttributes({ "pi.agent.tool.success": !failed });
            recordPiTelemetryContent(span, "pi.agent.tool.result", result);
            if (failed) span?.setStatus({ status: "error" });
            endToolCall(host);
            const completion: AgentToolCompletion = {
              name: tool.name,
              executionId,
              durationMs: Math.max(0, Date.now() - startedAt),
              ...(result === undefined ? {} : { result }),
              ...(failure === undefined ? {} : { error: failure }),
              ...(host.pausePending ? { paused: true } : {}),
            };
            try {
              void Promise.resolve(host.request.onToolCompleted?.(completion)).catch(
                () => undefined,
              );
            } catch {
              // Audit hooks are best effort and must never change tool behavior.
            }
          }
        },
      ),
  };
  // Pi runs a batch's calls at once; messages to the person still arrive in the order sent,
  // and a question or takeover pauses the turn only once the messages before it are out.
  const { execute } = agentTool;
  if (tool.name === "ask_user" || tool.name === "request_takeover")
    return {
      ...agentTool,
      execute: (...args) => (host.messageOrder ?? Promise.resolve()).then(() => execute(...args)),
    };
  if (tool.name !== "message_user") return agentTool;
  return {
    ...agentTool,
    execute: (...args) => {
      const result = (host.messageOrder ?? Promise.resolve()).then(() => execute(...args));
      host.messageOrder = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}

function isAgentToolExecutionResult(result: unknown): result is AgentToolExecutionResult {
  if (
    !result ||
    typeof result !== "object" ||
    !isInternalAgentToolResult(result) ||
    (result as { kind?: unknown }).kind !== "agent_tool_result" ||
    (((result as { terminate?: unknown }).terminate === true || isToolPauseResult(result)) &&
      !isInternalTermination(result)) ||
    !("content" in result)
  ) {
    return false;
  }
  const content = (result as { content?: unknown }).content;
  return (
    Array.isArray(content) &&
    content.every(
      (item) =>
        item &&
        typeof item === "object" &&
        ((item as { type?: unknown }).type === "text" ||
          (item as { type?: unknown }).type === "image"),
    )
  );
}

/** Origin + path only for activity chips; drop userinfo, query, and fragment. */
function redactActivityUrl(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return raw;
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // Never echo unparsed input — it may still contain userinfo/secrets.
    return "[invalid URL]";
  }
}

export interface EventQueue {
  push(event: AgentRuntimeEvent): void;
  fail(error: Error): void;
  close(): void;
  iterate(): AsyncIterable<AgentRuntimeEvent>;
}

export interface ToolHost {
  context?: Partial<AdapterContext>;
  modelFetch?: typeof globalThis.fetch;
  onContextDecision?: PiAgentRuntimeOptions["onContextDecision"];
  modelCallObserver?: ModelCallObserver;
  queue: EventQueue;
  request: AgentRunRequest;
  activeModel: RuntimeModelTarget;
  computerModeAllowed?: () => boolean;
  models: Models;
  model: Model<Api>;
  apiKey: string | undefined;
  toolCallBudget: ToolCallBudget;
  /** Fallback uniqueness when the model omits toolCallId. */
  toolCallSeq: { value: number };
  /** Transcript tool call ids renamed for uniqueness, mapped to the id the provider sent. */
  providerToolCallIds: Map<string, string>;
  abortTurn(): void;
  signal: AbortSignal;
  agentNamespace?: string;
  pausePending: boolean;
  captureCheckpoint?: (toolCallId: string, executionId: string) => Promise<void>;
  /** Shell commands that returned output and are still running. */
  pendingShells: Array<Promise<FinishedShellCommand>>;
  toolResultRecovery?: ToolResultRecovery;
  /** Model responses started by the main agent. Helpers reset it, so each of their calls counts. */
  modelResponses?: number;
  hasNarrated?: () => boolean;
  /** Connector tools find_tool found this turn, by id, for use_tool to run. */
  foundConnectorTools?: Map<string, string>;
  /** The latest message_user call, which the next one waits for. */
  messageOrder?: Promise<void>;
  /** The runtime warns the model of a nearly spent budget itself, outside tool results. */
  steersBudgetWarning?: boolean;
}

export const WRAP_UP_STOPPED_NOTE = "I stopped here because this task used all its tool calls.";

export function toolCallBudgetExceededMessage(limit: number) {
  return `I stopped after reaching the limit of ${limit} tool calls in this turn. Send another message to continue.`;
}

/**
 * The ask card's detail is the one tool argument the product keeps outside the tool call
 * itself: on the card, in the turn checkpoint and in the recorded session. Redact and cap
 * it once, at the argument boundary, so every downstream copy holds the safe value.
 */
export function redactedAskUserDetail(
  detail: string,
  secrets: readonly string[] | undefined,
): string {
  const redacted = redactSecrets(detail, secrets ?? []);
  // A draft within the schema's maxLength is kept as redacted, unchanged. Only a
  // longer one (redaction can expand a short secret past the limit) is cut, one
  // unit below the limit so the appended ellipsis stays within it, stepping back
  // over a surrogate pair the cut would split.
  if (redacted.length <= MAX_APPROVAL_DETAIL_LENGTH) return redacted;
  let capped = redacted.slice(0, MAX_APPROVAL_DETAIL_LENGTH - 1);
  const last = capped.charCodeAt(capped.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) capped = capped.slice(0, -1);
  return `${capped}…`;
}

/** The arguments an ask_user call carries: directly, or nested in a use_tool wrapper
 * (the wrapper's own normalizer unwraps them, but the streamed message records the
 * nested object verbatim). */
function askUserScrubTarget(call: {
  name?: string;
  arguments?: unknown;
}): Record<string, unknown> | undefined {
  // A provider can stream malformed arguments (a bare string or number); argument
  // preparation rejects those later, so there is nothing to scrub here.
  const args = asObject(call.arguments);
  if (call.name === "ask_user") return args;
  if (call.name !== USE_TOOL || args?.name !== "ask_user") return undefined;
  return asObject(args.arguments);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/** Redacts the ask card's detail in a streamed assistant message, in place, so the session
 * transcript, the turn checkpoint and later provider payloads never hold the raw value. */
export function redactAskUserDetailInMessage(
  message: { role: string; content?: unknown },
  secrets: readonly string[] | undefined,
): void {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const part of message.content) {
    const call = part as { type?: string; name?: string; arguments?: unknown };
    if (call?.type !== "toolCall") continue;
    // A use_tool wrapper can carry ask_user's arguments as a bare string, which argument
    // preparation rejects but the message keeps; redact it whole so no kept copy holds a raw
    // secret. (Unparseable direct arguments reach here as {} plus the parser's argumentsError.)
    const wrapper = call.name === USE_TOOL ? asObject(call.arguments) : undefined;
    if (wrapper?.name === "ask_user" && typeof wrapper.arguments === "string") {
      wrapper.arguments = redactSecrets(wrapper.arguments, secrets ?? []);
    }
    const args = askUserScrubTarget(call);
    if (!args) continue;
    if (typeof args.detail === "string") {
      if (args.detail) args.detail = redactedAskUserDetail(args.detail, secrets);
    } else if ("detail" in args) {
      // A non-string detail never reaches the card (the argument normalizer drops
      // it); drop it here too, so no kept copy holds the raw value.
      delete args.detail;
    }
  }
}

export function toolCallBudgetFor(runId: string, savedCount = 0): ToolCallBudget {
  const existing = toolCallBudgetsByRun.get(runId);
  if (existing) {
    existing.inFlight = 0;
    existing.limit = maxToolCallsPerTurn();
    existing.count = Math.max(existing.count, savedCount);
    // Response numbers restart with each run, so a resumed turn past its limit gets no new window.
    if (existing.limit > 0 && existing.count > existing.limit)
      existing.refused = TOOL_CALL_BUDGET_MAX_REFUSALS;
    return existing;
  }
  const limit = maxToolCallsPerTurn();
  const budget: ToolCallBudget = {
    count: savedCount,
    exceeded: false,
    limit,
    inFlight: 0,
    ...(limit > 0 && savedCount > limit ? { refused: TOOL_CALL_BUDGET_MAX_REFUSALS } : {}),
  };
  if (budget.limit > 0) toolCallBudgetsByRun.set(runId, budget);
  return budget;
}

export function releaseToolCallBudget(runId: string, keepForResume: boolean) {
  if (!keepForResume) toolCallBudgetsByRun.delete(runId);
}

function maybeAbortToolCallBudget(host: ToolHost) {
  if (host.toolCallBudget.exceeded && host.toolCallBudget.inFlight === 0) {
    host.abortTurn();
  }
}

function beginToolCall(host: ToolHost): boolean {
  const budget = host.toolCallBudget;
  if (budget.limit <= 0) {
    budget.count += 1;
    return true;
  }
  if (budget.exceeded) {
    maybeAbortToolCallBudget(host);
    return false;
  }
  budget.count += 1;
  if (budget.count <= budget.limit) {
    budget.inFlight += 1;
    return true;
  }
  // The response that ran past the limit gets its calls refused with a request to answer,
  // rather than losing the turn's work. A further response that still calls tools stops it.
  const response = host.modelResponses ?? 0;
  budget.refusedInResponse ??= response;
  budget.refused = (budget.refused ?? 0) + 1;
  if (response === budget.refusedInResponse && budget.refused <= TOOL_CALL_BUDGET_MAX_REFUSALS) {
    return false;
  }
  if (!budget.exceeded) {
    budget.exceeded = true;
    host.queue.push({
      type: "progress",
      text: `Stopped: more than ${budget.limit} tool calls in one turn.`,
    });
  }
  maybeAbortToolCallBudget(host);
  return false;
}

export function toolCallBudgetWarningFor(budget: ToolCallBudget): string | undefined {
  const remaining = budget.limit - budget.count;
  if (budget.limit <= 0 || remaining >= TOOL_CALL_BUDGET_WARNING_AT) return undefined;
  return toolCallBudgetWarning(remaining, budget.limit);
}

function endToolCall(host: ToolHost) {
  host.toolCallBudget.inFlight = Math.max(0, host.toolCallBudget.inFlight - 1);
  maybeAbortToolCallBudget(host);
}

export function createQueue(): EventQueue {
  const items: AgentRuntimeEvent[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let failure: Error | undefined;
  return {
    push(event) {
      items.push(event);
      wake?.();
    },
    fail(error) {
      failure = error;
      closed = true;
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *iterate() {
      while (true) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (failure) throw failure;
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}
