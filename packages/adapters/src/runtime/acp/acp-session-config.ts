import type { ThinkingLevel } from "@rakazo/contracts";
import { ThinkingLevelSchema } from "@rakazo/contracts";
import { clampCatalogThinkingLevel, retry } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import type { AcpConnection } from "./acp-connection.js";
import { AcpRequestError } from "./acp-connection.js";

type Update = Record<string, unknown>;

/** Tries in total for a session that comes without a model choice: about 4 s of backoff. */
const MODEL_CHOICE_TRIES = 5;
/** What a CLI answers a setting value it does not offer with. */
const INVALID_PARAMS = -32602;

class NoModelChoice extends Error {
  constructor(readonly opened: Update) {
    super("The session offers no model choice");
  }
}

/**
 * For a CLI whose models can load late, opens a session again, with backoff, while it comes
 * without a model choice, and gives back the last answer when every try lacks one. `close` ends
 * each session given up on.
 */
export async function openWithModelChoice(
  open: () => Promise<Update>,
  descriptor: Pick<AcpAgentDescriptor, "id" | "modelsLoadLate">,
  signal: AbortSignal,
  close?: (sessionId: string) => Promise<unknown>,
): Promise<Update> {
  if (!descriptor.modelsLoadLate) return open();
  try {
    return await retry(
      async () => {
        const opened = await open();
        if (!modelChoice(opened)) throw new NoModelChoice(opened);
        return opened;
      },
      {
        attempts: MODEL_CHOICE_TRIES,
        retryable: (error) => error instanceof NoModelChoice,
        onRetry: (error, attempt, delayMs) => {
          const { sessionId } = (error as NoModelChoice).opened;
          // Not awaited, so a CLI that never answers cannot hold up the next try or a stop.
          if (close && typeof sessionId === "string") {
            void bestEffort("Close a session that listed no models", close(sessionId));
          }
          getLogger().warn("The agent CLI's session listed no models; opening it again", {
            agent: descriptor.id,
            attempt,
            delayMs,
          });
        },
        signal,
      },
    );
  } catch (error) {
    if (error instanceof NoModelChoice) return error.opened;
    throw error;
  }
}

export function modelChoice(state: Update | undefined): Update | undefined {
  return configOptions(state).find(
    (option) => option.category === "model" || option.id === "model",
  );
}

/**
 * Chooses the deployment model when the CLI offers a model choice for the session, and returns
 * the session's settings for that model.
 */
export async function selectModel(
  agent: AcpConnection,
  sessionId: string,
  opened: Update | undefined,
  modelId: string,
  descriptor: AcpAgentDescriptor,
  step: <T>(work: Promise<T>) => Promise<T>,
): Promise<Update[]> {
  const options = configOptions(opened);
  const choice = modelChoice(opened);
  // Running on whatever the CLI defaults to would spend the plan on a model nobody chose.
  if (!choice) throw new Error(`${descriptor.label} offers no model choice for its sessions.`);
  if (choice.currentValue === modelId) return options;
  const values = flattenValues(choice.options);
  if (values.length && !values.includes(modelId)) {
    throw new Error(
      `${descriptor.label} on this server has no model "${modelId}". Set PI_DEFAULT_MODEL to one of: ${values.slice(0, 20).join(", ")}${values.length > 20 ? `, and ${values.length - 20} more the CLI lists` : ""}.`,
    );
  }
  const changed = await step(
    agent.request<Update>("session/set_config_option", {
      sessionId,
      configId: choice.id,
      value: modelId,
    }),
  );
  // The answer holds every setting, including the levels the new model offers; the previous
  // model's would not apply.
  return configOptions(changed);
}

function configOptions(state: Update | undefined): Update[] {
  return Array.isArray(state?.configOptions) ? (state.configOptions as Update[]) : [];
}

/**
 * Runs the session at the level its model offers closest to the one asked for, as the pickers
 * round it, else its lowest. A model with no level choice, or a CLI that refuses the level, keeps
 * its own.
 */
export async function selectThinkingLevel(
  agent: AcpConnection,
  sessionId: string,
  options: Update[],
  level: ThinkingLevel | null | undefined,
  step: <T>(work: Promise<T>) => Promise<T>,
): Promise<void> {
  const choice = options.find((option) => option.category === "thought_level");
  if (!level || !choice) return;
  const offered = new Set(flattenValues(choice.options));
  const levels = ThinkingLevelSchema.options.filter((known) => offered.has(known));
  const value = clampCatalogThinkingLevel(level, levels) ?? levels[0];
  if (!value || value === choice.currentValue) return;
  try {
    await step(
      agent.request("session/set_config_option", { sessionId, configId: choice.id, value }),
    );
  } catch (error) {
    // Only a refused level leaves the turn running; a sign-in error, a stop or a lost CLI ends it.
    if (!(error instanceof AcpRequestError && error.code === INVALID_PARAMS)) throw error;
    getLogger().warn("The agent CLI refused the thinking level", {
      level: value,
      error: error.message,
    });
  }
}

function flattenValues(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option: Update) =>
    Array.isArray(option?.options)
      ? flattenValues(option.options)
      : typeof option?.value === "string"
        ? [option.value]
        : [],
  );
}
