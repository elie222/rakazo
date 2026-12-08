import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionSetupError } from "@rakazo/contracts";
import { abortableDelay, deadlineSignal } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { cliEnv } from "../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import { AcpRequestError, startAcpAgent } from "./acp-connection.js";

const PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32000;
const PROBE_TIMEOUT_MS = 20_000;

type Update = Record<string, unknown>;

type ProbedCliModel = { id: string; label: string };
export type ProbedCliModels = { models: ProbedCliModel[]; defaultModelId?: string };

/**
 * Verifies a personal agent CLI installation and sign-in without sending a prompt or enabling any
 * tools, and returns the models the CLI offers for this account.
 */
export async function probeAcpAgent(
  descriptor: AcpAgentDescriptor,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ProbedCliModels> {
  const cwd = await mkdtemp(join(tmpdir(), "rakazo-acp-probe-"));
  const files = await mkdtemp(join(tmpdir(), "rakazo-acp-probe-files-"));
  const signal = deadlineSignal(options.timeoutMs ?? PROBE_TIMEOUT_MS, options.signal);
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
      () =>
        new ConnectionSetupError(
          !options.signal?.aborted
            ? `${descriptor.label} did not respond in time. Try again.`
            : `Could not verify ${descriptor.label}. Try again.`,
        ),
    );
    signal.throwIfAborted();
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
    stopAgent = () => agent.stop();

    const step = <T>(work: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () =>
          finish(() =>
            reject(
              new ConnectionSetupError(
                !options.signal?.aborted
                  ? `${descriptor.label} did not respond in time. Try again.`
                  : `Could not verify ${descriptor.label}. Try again.`,
              ),
            ),
          );
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        void agent.exited.then((reason) => {
          if ((reason as NodeJS.ErrnoException).code === "ENOENT") {
            finish(() => reject(new ConnectionSetupError(descriptor.notInstalled)));
            return;
          }
          const stderr = agent.stderrTail();
          finish(() =>
            reject(
              new ConnectionSetupError(
                `${descriptor.label} ${reason.message}.${stderr ? ` ${stderr}` : ""}`,
              ),
            ),
          );
        });
        void work.then(
          (value) => finish(() => resolve(value)),
          (error: unknown) => {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
              finish(() => reject(new ConnectionSetupError(descriptor.notInstalled)));
              return;
            }
            if (error instanceof AcpRequestError && error.code === AUTH_REQUIRED) {
              finish(() =>
                reject(
                  new ConnectionSetupError(
                    descriptor.signIn
                      ? `${descriptor.label} is not signed in. ${descriptor.signIn}`
                      : `${descriptor.label} is not signed in.`,
                  ),
                ),
              );
              return;
            }
            finish(() =>
              reject(
                error instanceof ConnectionSetupError
                  ? error
                  : new ConnectionSetupError(
                      error instanceof Error ? error.message : String(error),
                    ),
              ),
            );
          },
        );
      });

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
    const sessionId = typeof opened.sessionId === "string" ? opened.sessionId : undefined;
    try {
      const result = extractModels(opened, descriptor);
      if (endSession && sessionId) {
        await Promise.race([
          bestEffort("close ACP probe session", agent.request(endSession, { sessionId })),
          bestEffort("wait for ACP probe session close", abortableDelay(500, signal)),
        ]);
      }
      return result;
    } finally {
      agent.stop();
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

function extractModels(opened: Update, descriptor: AcpAgentDescriptor): ProbedCliModels {
  const options = Array.isArray(opened.configOptions) ? (opened.configOptions as Update[]) : [];
  const choice = options.find((option) => option.category === "model" || option.id === "model");
  if (!choice) {
    throw new ConnectionSetupError(`${descriptor.label} offers no model choice for its sessions.`);
  }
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

function raceAbort<T>(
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
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
