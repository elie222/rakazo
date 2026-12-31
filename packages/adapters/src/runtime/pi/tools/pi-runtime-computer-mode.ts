import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentRunModel, AgentRunRequest, ConnectorTool } from "@rakazo/adapter-kit";
import { DEFAULT_THINKING_LEVEL } from "@rakazo/contracts";
import { computerModeToolUnavailableReason } from "../../../runs/tools/run-tool-selection.prompt.js";
import type {
  ComputerModeCheckpoint,
  TurnModelSelection,
} from "../../../runs/turn/turn-checkpoint.js";
import { computerModeToolDefinition } from "../../../tools/builtin.tool-definition.js";
import type { RuntimeModelTarget } from "../pi-runtime-models.js";
import {
  cardOutputCeiling,
  modelForCompletion,
  resolveRuntimeModel,
  sameModelTarget,
  targetAcceptsImages,
} from "../pi-runtime-models.js";
import { parametersFor } from "./pi-runtime-tool-parameters.js";

export const COMPUTER_MODE_TOOLS = new Set([
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "browser_run",
  "open_path",
  "launch_app",
  "request_takeover",
  "user_computer_observe",
  "user_computer_act",
]);

/**
 * Outside computer mode, offered screen tools are hidden from find_tool and reported as
 * unavailable with a pointer to enter_computer_mode instead of falling through to unknown.
 */
export function computerModeFindTools(
  deferred: readonly ConnectorTool[],
  listed: readonly ConnectorTool[],
  unavailableToolReasons: Readonly<Record<string, string>> | undefined,
  computerModeAllowed: (() => boolean) | undefined,
) {
  if (!computerModeAllowed || computerModeAllowed()) {
    return { deferred, unavailableToolReasons };
  }
  const hidden = [...deferred, ...listed].filter(
    (candidate) => !candidate.route && COMPUTER_MODE_TOOLS.has(candidate.name),
  );
  return {
    deferred: deferred.filter((candidate) => !COMPUTER_MODE_TOOLS.has(candidate.name)),
    unavailableToolReasons: hidden.length
      ? {
          ...unavailableToolReasons,
          ...Object.fromEntries(
            hidden.map((candidate) => [
              candidate.name,
              computerModeToolUnavailableReason(candidate.name),
            ]),
          ),
        }
      : unavailableToolReasons,
  };
}

export function turnModelSelection(config: AgentRunModel): TurnModelSelection {
  return {
    provider: config.provider,
    id: config.id,
    connectionId: config.connectionId,
    ...(config.fixedPersonalConnection && { fixedPersonalConnection: true }),
    auth: config.oauth ? "oauth" : "api-key",
    thinkingLevel: config.thinkingLevel,
  };
}

function validSelection(value: TurnModelSelection): boolean {
  return Boolean(
    value &&
      typeof value.provider === "string" &&
      value.provider &&
      typeof value.id === "string" &&
      value.id &&
      (value.connectionId === undefined || typeof value.connectionId === "string") &&
      (value.fixedPersonalConnection === undefined ||
        (value.fixedPersonalConnection === true && value.connectionId)) &&
      (value.auth === "oauth" || value.auth === "api-key") &&
      (value.thinkingLevel == null ||
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value.thinkingLevel)),
  );
}

/** Resolve pinned identities through the caller's authenticated resolver, never saved credentials. */
export async function restoreComputerModels(
  request: Pick<AgentRunRequest, "resolveFallbackModel" | "resolveModel">,
  state: ComputerModeCheckpoint,
) {
  if (
    state.version !== 1 ||
    !["main", "computer"].includes(state.mode) ||
    !validSelection(state.main) ||
    !validSelection(state.computer)
  )
    throw new Error("Unsupported computer mode checkpoint");
  const main = await restoreTurnModel(request, state.main);
  const computer = await restoreTurnModel(request, state.computer);
  return { main, computer };
}

export async function restoreTurnModel(
  request: Pick<AgentRunRequest, "resolveFallbackModel" | "resolveModel">,
  selection: TurnModelSelection,
): Promise<AgentRunModel> {
  if (!validSelection(selection)) throw new Error("Unsupported turn checkpoint model");
  const config = request.resolveFallbackModel
    ? await request.resolveFallbackModel(selection.provider, selection.id, selection.connectionId)
    : !selection.connectionId && request.resolveModel
      ? await request.resolveModel(selection.provider, selection.id)
      : undefined;
  if (
    !config ||
    !sameModelTarget(config, selection) ||
    turnModelSelection(config).auth !== selection.auth
  )
    throw new Error("Pinned turn model is unavailable");
  return {
    ...config,
    fixedPersonalConnection: selection.fixedPersonalConnection,
    thinkingLevel: selection.thinkingLevel,
  };
}

export function computerTarget(
  config: AgentRunModel,
  contextBudgetTokens?: number,
): RuntimeModelTarget {
  // Explicit configuration only: never borrow the main role's or environment credentials.
  if (!config.oauth && !config.apiKey && config.provider !== "openai-compatible")
    throw new Error("Computer model requires an explicitly authenticated configuration");
  const selected = resolveRuntimeModel(config);
  if (!selected.model) throw new Error("Computer model is unavailable");
  if (!targetAcceptsImages({ config, model: selected.model }))
    throw new Error("Computer model must support image input");
  return {
    config: { ...config, thinkingLevel: config.thinkingLevel ?? DEFAULT_THINKING_LEVEL },
    models: selected.models,
    model: modelForCompletion(selected.model, config.maxTokens, contextBudgetTokens),
    cardMaxTokens: cardOutputCeiling(selected.model, selected.hasCardCeiling),
    apiKey: selected.apiKey,
    credentials: selected.credentials,
  };
}

export function computerTransitionTool(
  mode: "main" | "computer",
  transition: () => void | Promise<void>,
  signal: AbortSignal,
): AgentTool {
  const entering = mode === "main";
  const field = entering ? "goal" : "summary";
  const definition = computerModeToolDefinition(entering);
  return {
    name: definition.name,
    label: definition.name,
    description: definition.description,
    parameters: parametersFor(definition),
    executionMode: "sequential",
    execute: async (_id, args) => {
      signal.throwIfAborted();
      await transition();
      return {
        content: [{ type: "text", text: String((args as Record<string, unknown>)[field]) }],
        details: {},
      };
    },
  };
}
