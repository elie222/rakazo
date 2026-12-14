import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThinkingLevel } from "@rakazo/contracts";
import { ConnectionSetupError, parseThinkingLevels } from "@rakazo/contracts";
import { abortableDelay, deadlineSignal } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { cliEnv } from "../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import { AcpRequestError, startAcpAgent } from "./acp-connection.js";

export class AcpSignInRequiredError extends ConnectionSetupError {}

const PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32000;
const PROBE_TIMEOUT_MS = 20_000;
const THINKING_PROBE_TIMEOUT_MS = 5_000;
const MAX_THINKING_LEVEL_PROBES = 30;

type Update = Record<string, unknown>;

type ProbedCliModel = { id: string; label: string; thinkingLevels?: ThinkingLevel[] };
export type ProbedCliModels = { models: ProbedCliModel[]; defaultModelId?: string };

/**
 * Verifies a personal agent CLI installation and sign-in without sending a prompt or enabling any
 * tools, and returns the models the CLI offers for this account.
 */
export async function probeAcpAgent(
  descriptor: AcpAgentDescriptor,
  options: { signal?: AbortSignal } = {},
): Promise<ProbedCliModels> {
  const cwd = await mkdtemp(join(tmpdir(), "rakazo-acp-probe-"));
  const files = await mkdtemp(join(tmpdir(), "rakazo-acp-probe-files-"));
  const signal = deadlineSignal(PROBE_TIMEOUT_MS, options.signal);
  const abortError = () =>
    new ConnectionSetupError(
      !options.signal?.aborted
        ? `${descriptor.label} did not respond in time. Try again.`
        : `Could not verify ${descriptor.label}. Try again.`,
      { cause: signal.reason },
    );
  let stopAgent: (() => void) | undefined;
  try {
    const launch = await raceAbort(
      descriptor.launch({
        files,
        instructions: "",
        toolServer: "",
        env: cliEnv(process.env),
      }),
      signal,
      abortError,
    );
    const agent = startAcpAgent(
      descriptor.command,
      launch.args,
      { cwd, env: launch.env },
      {
        onNotification() {},
        async onRequest(method) {
          if (method === "session/request_permission") {
            return { outcome: { outcome: "cancelled" } };
          }
          throw new AcpRequestError(method, -32601, "Method not found");
        },
      },
    );
    let stopping = false;
    let loggedStderr = false;
    stopAgent = () => {
      stopping = true;
      agent.stop();
    };

    const step = <T>(work: Promise<T>): Promise<T> =>
      raceAbort(
        Promise.race([
          work.catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
              throw new ConnectionSetupError(descriptor.notInstalled, { cause: error });
            }
            if (error instanceof AcpRequestError && error.code === AUTH_REQUIRED) {
              throw new AcpSignInRequiredError(
                descriptor.signIn
                  ? `${descriptor.label} is not signed in. ${descriptor.signIn}`
                  : `${descriptor.label} is not signed in.`,
                { cause: error },
              );
            }
            throw error instanceof ConnectionSetupError
              ? error
              : new ConnectionSetupError(error instanceof Error ? error.message : String(error));
          }),
          agent.exited.then((reason): never => {
            if ((reason as NodeJS.ErrnoException).code === "ENOENT") {
              throw new ConnectionSetupError(descriptor.notInstalled, { cause: reason });
            }
            if (!stopping && !loggedStderr) {
              const stderr = agent.stderrTail();
              if (stderr) {
                loggedStderr = true;
                getLogger().warn("Personal CLI probe exited with stderr", {
                  agent: descriptor.id,
                  stderr,
                });
              }
            }
            throw new ConnectionSetupError(`${descriptor.label} ${reason.message}.`);
          }),
        ]),
        signal,
        abortError,
      );

    const init = await step(
      agent.request<Update>("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }),
    );
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new ConnectionSetupError(
        `${descriptor.label} speaks Agent Client Protocol version ${String(init.protocolVersion)}, not ${PROTOCOL_VERSION}.`,
      );
    }
    const capabilities = (init.agentCapabilities ?? {}) as Update;
    const sessionCapabilities = (capabilities.sessionCapabilities ?? {}) as Update;
    const endSession = sessionCapabilities.delete
      ? "session/delete"
      : sessionCapabilities.close
        ? "session/close"
        : undefined;
    const sessionMeta = descriptor.sessionMeta?.({ instructions: "" });
    const opened = await step(
      agent.request<Update>("session/new", {
        cwd,
        mcpServers: [],
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      }),
    );
    const sessionId = typeof opened.sessionId === "string" ? opened.sessionId.trim() : "";
    if (!sessionId) {
      throw new ConnectionSetupError(`${descriptor.label} did not start a session.`);
    }
    try {
      const probed = extractModels(opened, descriptor);
      await probeThinkingLevels(agent, sessionId, opened, probed.models, step, options.signal);
      return probed;
    } finally {
      if (endSession) {
        await Promise.race([
          bestEffort("close ACP probe session", agent.request(endSession, { sessionId })),
          bestEffort("wait for ACP probe session close", abortableDelay(500, signal)),
        ]);
      }
      stopAgent();
    }
  } catch (error) {
    if (error instanceof ConnectionSetupError) throw error;
    throw new ConnectionSetupError(error instanceof Error ? error.message : String(error));
  } finally {
    stopAgent?.();
    await bestEffort("clean up ACP probe directory", rm(cwd, { recursive: true, force: true }));
    await bestEffort("clean up ACP probe files", rm(files, { recursive: true, force: true }));
  }
}

export function findAcpConfigOption(configOptions: unknown, category: string): Update | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return (configOptions as Update[]).find(
    (option) =>
      option &&
      typeof option === "object" &&
      (option.category === category || option.id === category),
  );
}

export function flattenAcpOptionValues(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option: Update) =>
    Array.isArray(option?.options)
      ? flattenAcpOptionValues(option.options)
      : typeof option?.value === "string"
        ? [option.value]
        : [],
  );
}

export function extractAcpThinkingLevels(configOptions: unknown): ThinkingLevel[] {
  const choice = findAcpConfigOption(configOptions, "thought_level");
  if (!choice) return [];
  return parseThinkingLevels(flattenAcpOptionValues(choice.options));
}

async function probeThinkingLevels(
  agent: ReturnType<typeof startAcpAgent>,
  sessionId: string,
  opened: Update,
  models: ProbedCliModel[],
  step: <T>(work: Promise<T>) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<void> {
  const modelChoice = findAcpConfigOption(opened.configOptions, "model");
  const currentValue =
    typeof modelChoice?.currentValue === "string" && modelChoice.currentValue.trim()
      ? modelChoice.currentValue.trim()
      : undefined;
  const activeModelId = currentValue ?? (models.length === 1 ? models[0]?.id : undefined);
  const probedLevels = new Map<string, ThinkingLevel[]>();
  const initialLevels = extractAcpThinkingLevels(opened.configOptions);
  if (activeModelId) probedLevels.set(activeModelId, initialLevels);
  const configId = typeof modelChoice?.id === "string" ? modelChoice.id : undefined;
  if (configId && models.length > 1) {
    const thinkingSignal = deadlineSignal(THINKING_PROBE_TIMEOUT_MS, callerSignal);
    let probed = 0;
    for (const model of models) {
      if (model.id === activeModelId) continue;
      if (probed >= MAX_THINKING_LEVEL_PROBES || thinkingSignal.aborted) break;
      probed += 1;
      let updated: Update;
      try {
        updated = await raceAbort(
          step(
            agent.request<Update>("session/set_config_option", {
              sessionId,
              configId,
              value: model.id,
            }),
          ),
          thinkingSignal,
          () => new Error("Thinking level probe timed out"),
        );
      } catch (error) {
        if (callerSignal?.aborted) throw error;
        // Stop probing extra models if switching fails or times out; the model list is already valid.
        break;
      }
      if (!Array.isArray(updated?.configOptions)) break;
      probedLevels.set(model.id, extractAcpThinkingLevels(updated.configOptions));
    }
  }
  // Only attach thinkingLevels when at least one model on this CLI advertises thought_level.
  if (![...probedLevels.values()].some((levels) => levels.length > 0)) return;
  for (const model of models) {
    const levels = probedLevels.get(model.id);
    if (levels !== undefined) model.thinkingLevels = levels;
  }
}

function extractModels(opened: Update, descriptor: AcpAgentDescriptor): ProbedCliModels {
  const choice = findAcpConfigOption(opened.configOptions, "model");
  if (!choice) {
    throw new ConnectionSetupError(`${descriptor.label} offers no model choice for its sessions.`);
  }
  // An explicit empty list withdraws even a previously selected model. Missing
  // or malformed options alone are not evidence of an empty catalog.
  if (Array.isArray(choice.options) && choice.options.length === 0) return { models: [] };
  const models = flattenModelOptions(choice.options);
  const currentValue =
    typeof choice.currentValue === "string" && choice.currentValue.trim()
      ? choice.currentValue.trim()
      : undefined;
  if (models.length === 0 && currentValue) {
    return { models: [{ id: currentValue, label: currentValue }], defaultModelId: currentValue };
  }
  if (models.length === 0) {
    throw new ConnectionSetupError(`${descriptor.label} did not list any models for this account.`);
  }
  const defaultModelId =
    currentValue && models.some((model) => model.id === currentValue)
      ? currentValue
      : models[0]?.id;
  return { models, ...(defaultModelId ? { defaultModelId } : {}) };
}

function flattenModelOptions(options: unknown): ProbedCliModel[] {
  if (!Array.isArray(options)) return [];
  const seen = new Set<string>();
  const models: ProbedCliModel[] = [];
  const visit = (items: unknown[]) => {
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const option = raw as Update;
      if (Array.isArray(option.options)) {
        visit(option.options);
        continue;
      }
      if (typeof option.value !== "string" || !option.value.trim()) continue;
      const id = option.value.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      const label =
        typeof option.name === "string" && option.name.trim()
          ? option.name.trim()
          : typeof option.label === "string" && option.label.trim()
            ? option.label.trim()
            : id;
      models.push({ id, label });
    }
  };
  visit(options);
  return models;
}

export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbortError: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(onAbortError()));
    // Always attach handlers so a late rejection after abort never becomes unhandled.
    void promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}
