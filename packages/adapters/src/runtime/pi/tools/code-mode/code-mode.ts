import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { anySignal, deadlineSignal, isRecord, redactSecrets } from "@rakazo/core";
import { looksLikeCredential } from "@rakazo/core/credentials";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { terminatingToolResult } from "../../../../approvals/approval-effect.js";
import { isRunningShellCommand } from "../../../../computers/sandbox/shell-command-stream.js";
import { NO_RESPONSE } from "../../../../runs/assembly/silent-reply.js";
import { toolCompletionOutcome } from "../../../../runs/turn/tool-completion-audit.js";
import { toolResultError } from "../../../../runs/turn/tool-result-error.js";
import { clipToolResultText } from "../../pi-runtime-limits.js";
import type { ToolHost } from "../pi-runtime-tools.js";
import { codeModeErrors, routineCodeModeTool } from "./code-mode.tool-definition.js";

const message = z.union([
  z.strictObject({
    call: z.strictObject({
      name: z.string().min(1).max(128),
      onOversize: z.literal("returnError").optional(),
      arguments: z.record(z.string(), z.unknown()).default({}),
    }),
  }),
  z.strictObject({ value: z.unknown(), quiet: z.boolean() }),
  z.strictObject({ error: z.string() }),
]);

export function codeModeRuntime(botId: string) {
  const path = process.env.CODE_MODE_DENO;
  if (!path || !isAbsolute(path)) return;
  const cohort = process.env.CODE_MODE_BOT_IDS?.trim();
  if (cohort && (!botId || !cohort.split(",").some((id) => id.trim() === botId))) return;
  try {
    accessSync(path, constants.X_OK);
    if (!statSync(path).isFile()) return;
    // API and worker bundles live outside the adapter package.
    const runner = createRequire(import.meta.url).resolve("@rakazo/adapters/code-mode-runner");
    const wasm = createRequire(runner).resolve("quickjs-wasi/quickjs.wasm");
    for (const file of [runner, wasm]) {
      accessSync(file, constants.R_OK);
      if (!statSync(file).isFile()) return;
    }
    return { deno: path, runner, wasm };
  } catch {
    // Keep direct tools available if this executor lacks the configured runtime.
    return;
  }
}

function result(text: string): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: clipToolResultText(text) }], details: undefined };
}

/** Literal ISO date (YYYY-MM-DD) in a script indicates a date-bound query that must not be cached across ticks. */
const LITERAL_DATE = /\b20\d{2}-\d{2}-\d{2}\b/;

export function codeModeAgentTool(
  wrapper: AgentTool,
  useTool: AgentTool,
  host: ToolHost,
): AgentTool {
  const resuming = Boolean(host.request.turnCheckpoint || host.request.resumeFromCheckpoint);
  return {
    ...wrapper,
    ...(!resuming && host.request.routineScript
      ? {
          description: routineCodeModeTool.description,
          parameters: routineCodeModeTool.inputSchema as AgentTool["parameters"],
        }
      : {}),
    executionMode: "sequential",
    prepareArguments(args) {
      // Strip legacy `save` from in-flight checkpoints or callers that still send it.
      if (isRecord(args) && "save" in args) {
        const { save: _save, ...once } = args;
        return wrapper.prepareArguments?.(once) ?? once;
      }
      return wrapper.prepareArguments?.(args) ?? args;
    },
    async execute(parentId, params, signal, update) {
      const runtime = codeModeRuntime(host.request.botId);
      const { code } = params as { code: string };
      let reuseOutcome = resuming
        ? "resumed"
        : host.toolCallBudget.count !== 1 + (host.findToolCalls ?? 0)
          ? "late"
          : typeof code === "string" && LITERAL_DATE.test(code)
            ? "fixed_date"
            : undefined;
      let execution = "runner_error";
      function rejectScript(reason: string, message: string): never {
        execution = reason;
        throw new Error(message);
      }
      if (!runtime || typeof code !== "string" || !code || code.length > 16000)
        throw new Error(codeModeErrors.invalidRequest);
      const started = performance.now();
      const calls: { name: string; status: string }[] = [];
      let inputBytes = 0;
      let outputBytes = 0;
      const deadline = deadlineSignal(
        60000,
        signal ? anySignal([host.signal, signal]) : host.signal,
      );
      deadline.throwIfAborted();
      const { deno, runner, wasm } = runtime;
      // Deno's own caches must not survive a run or be shared between users.
      await using directory = await mkdtempDisposable(join(tmpdir(), "rakazo-code-"));
      deadline.throwIfAborted();
      const child = spawn(
        deno,
        [
          "run",
          "--no-config",
          "--no-code-cache",
          "--no-lock",
          "--cached-only",
          "--no-prompt",
          "--deny-import",
          "--node-modules-dir=manual",
          "--v8-flags=--max-old-space-size=96",
          `--allow-read=${wasm}`,
          runner,
        ],
        {
          cwd: directory.path,
          env: { DENO_DIR: directory.path },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const stop = () => child.kill("SIGKILL");
      deadline.addEventListener("abort", stop, { once: true });
      child.on("error", () => child.stdout.destroy());
      child.stdin.on("error", stop);
      host.scriptExecution ??= { id: parentId, completed: [] };
      const script = host.scriptExecution;
      let count = 0;
      let pending = "";
      try {
        child.stdin.write(`${JSON.stringify({ code })}\n`);
        child.stdout.setEncoding("utf8");
        for await (const chunk of child.stdout) {
          deadline.throwIfAborted();
          pending += chunk;
          if (pending.length > 256 * 1024) rejectScript("too_large", codeModeErrors.outputTooLarge);
          if (!pending.includes("\n")) continue;
          const data = message.parse(JSON.parse(pending));
          pending = "";
          if ("error" in data) {
            execution = "script_error";
            return {
              ...result(
                codeModeErrors.scriptFailed(redactSecrets(data.error, host.request.secrets ?? [])),
              ),
              isError: true,
            };
          }
          if ("value" in data) {
            const text = redactSecrets(JSON.stringify(data.value), host.request.secrets ?? []);
            const canSave =
              !reuseOutcome &&
              count > 0 &&
              host.pendingShells.length === 0 &&
              toolResultError(data.value) === undefined &&
              clipToolResultText(text) === text;
            outputBytes = Buffer.byteLength(clipToolResultText(text));
            execution = "returned";
            reuseOutcome ??= canSave ? "eligible" : "invalid_result";
            if (canSave) {
              const usedConnectors: Record<string, string> = {};
              if (host.foundConnectorTools) {
                for (const [name, connectorId] of host.foundConnectorTools) {
                  if (code.includes(name) || calls.some((entry) => entry.name === name))
                    usedConnectors[name] = connectorId;
                }
              }
              if (Object.keys(usedConnectors).length > 0)
                host.request.routineScript?.save(code, usedConnectors);
              else host.request.routineScript?.save(code);
            }
            if (data.quiet && data.value === null && host.request.routineScript) {
              if (!canSave) {
                execution = "quiet_failed";
                return { ...result(codeModeErrors.quietFailed), isError: true };
              }
              execution = "quiet";
              outputBytes = 0;
              return terminatingToolResult(NO_RESPONSE, {});
            }
            return result(text);
          }
          if (++count > 32) rejectScript("tool_limit", codeModeErrors.toolLimit);
          if (["ask_user", "request_takeover", "request_secret"].includes(data.call.name))
            rejectScript("interactive", codeModeErrors.interactiveTool);
          const id = script.start
            ? `${parentId}_${count}`
            : JSON.stringify(["code", parentId, count]);
          script.pending = {
            name: data.call.name,
            arguments: data.call.arguments as Record<string, JsonValue>,
          };
          const call = { name: data.call.name, status: "failed" };
          calls.push(call);
          execution = "tool_error";
          const { onOversize, ...toolCall } = data.call;
          const response = await useTool.execute(id, toolCall, deadline, update);
          if (
            host.pausePending ||
            response.terminate ||
            (isRecord(response.details) && response.details.skipped === true)
          ) {
            execution = host.pausePending
              ? "paused"
              : response.terminate
                ? "terminated"
                : "skipped";
            call.status = execution;
            return response;
          }
          execution = "runner_error";
          deadline.throwIfAborted();
          const failed = toolCompletionOutcome({ result: response }) === "failed";
          if (failed || isRunningShellCommand(response.details)) reuseOutcome ??= "tool_incomplete";
          call.status = failed
            ? "failed"
            : isRunningShellCommand(response.details)
              ? "running"
              : "completed";
          script.completed.push({ name: data.call.name, failed });
          const text = response.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
          if (text.length > 256 * 1024) {
            if (!onOversize) rejectScript("too_large", codeModeErrors.resultTooLarge);
            reuseOutcome ??= "too_large";
            call.status = "too_large";
            child.stdin.write(`${JSON.stringify({ error: "result_too_large" })}\n`);
            continue;
          }
          const safe = redactSecrets(text, host.request.secrets ?? []);
          inputBytes += Buffer.byteLength(safe);
          let value: unknown = safe;
          try {
            value = JSON.parse(safe);
          } catch {
            /* Plain-text tool result. */
          }
          child.stdin.write(`${JSON.stringify(value)}\n`);
        }
        deadline.throwIfAborted();
        throw new Error(codeModeErrors.stopped);
      } catch (error) {
        if (deadline.aborted)
          execution = signal?.aborted || host.signal.aborted ? "cancelled" : "timed_out";
        throw error;
      } finally {
        host.scriptExecution = undefined;
        deadline.removeEventListener("abort", stop);
        stop();
        await closed;
        const metrics = {
          replay: Boolean(script.start),
          durationMs: Math.round(performance.now() - started),
          inputBytes,
          outputBytes,
        };
        if (host.request.recordCodeMode) {
          const clean = (value: string) => redactSecrets(value, host.request.secrets ?? []);
          const source = clean(code);
          await bestEffort(
            "code_mode.record",
            host.request.recordCodeMode({
              source: looksLikeCredential(source) ? null : source,
              ...metrics,
              outcome: execution,
              calls: calls.map(({ name, status }) => ({
                name: looksLikeCredential(name) ? "[redacted]" : clean(name),
                status,
              })),
            }),
          );
        }
        if (host.request.routineScript) {
          getLogger().info("routine.script_attempt", {
            ...metrics,
            toolCallCount: calls.length,
            outcome: reuseOutcome ?? execution,
            execution,
            ...(execution === "tool_error" && { toolFailureStage: script.toolStage }),
          });
        }
      }
    },
  };
}
