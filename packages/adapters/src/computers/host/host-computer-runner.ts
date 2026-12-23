import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { LocalMcpError } from "../../mcp/local/local-mcp-protocol.js";
import { DesktopSandboxProvider } from "../../providers/computer/desktop/desktop-sandbox.js";
import { WorkspacePathError } from "../screens/computer-support.js";
import type { HostScreen } from "../screens/host-screen.js";
import { HostScreenError, screenTargetError } from "../screens/host-screen.js";
import { BrowserEgressRefusedError } from "./browser-egress-destination.js";
import type { HostComputerFrame, HostComputerRequest } from "./host-computer-protocol.js";
import {
  HOST_COMPUTER_MAX_FILE_BYTES,
  hostComputerDeadlineMs,
  hostComputerFileTooLargeMessage,
  hostComputerRequest,
  hostComputerRequestPool,
  isHostComputerLifecycle,
} from "./host-computer-protocol.js";

/** Where one request's frames go. A write may wait for the transport to drain. */
export interface HostComputerSink {
  /** Called once the request is accepted, before the first frame. */
  open(): void;
  write(frame: HostComputerFrame<unknown>): void | Promise<void>;
}

export type HostComputerOutcome = "invalid" | "disabled" | "busy" | "finished";

export interface HostComputerCall {
  readonly signal: AbortSignal;
  abort(): void;
  /** Validates and runs one request. Nothing is written after the call is aborted. */
  run(input: unknown, sink: HostComputerSink): Promise<HostComputerOutcome>;
  /** Releases the slot. Always call it, even when `run` was never reached. */
  end(): void;
}

/**
 * Runs host computer requests from any transport: the local HTTP listener and the outbound
 * device socket share validation, limits, cancellation, and error sanitizing.
 */
export function createHostComputerRunner(options: {
  root: string;
  screen?: HostScreen;
  browserEgress?: (
    request: Extract<HostComputerRequest, { method: "browserEgress" }>,
    signal: AbortSignal,
  ) => Promise<void>;
  browserEgressStatus?: (
    request: Extract<HostComputerRequest, { method: "browserEgressStatus" }>,
  ) => Promise<readonly string[] | null>;
  localMcp?: (
    request: Extract<HostComputerRequest, { method: "localMcp" }>,
    signal: AbortSignal,
  ) => Promise<unknown>;
}) {
  let admission: "enabled" | "paused" | "disabled" = "disabled";
  const active = new Map<
    AbortController,
    { botId: string; runId?: string; method: string } | undefined
  >();
  /** Each has its own approval and slots, apart from commands. */
  const separateRequests = {
    browserEgress: { active: new Set<AbortController>(), limit: 32 },
    browserEgressStatus: { active: new Set<AbortController>(), limit: 4 },
    localMcp: { active: new Set<AbortController>(), limit: 16 },
  };
  const provider = new DesktopSandboxProvider({
    root: options.root,
    hostRoots: [homedir()],
    maxFileBytes: HOST_COMPUTER_MAX_FILE_BYTES,
  });

  // Reconstruct only our own workspace path. Never trust a caller's providerRef or filesystem root.
  function ref(botId: string): ComputerRef {
    const key = createHash("sha256").update(botId).digest("hex");
    return {
      id: `desktop-${key}`,
      botId: key,
      kind: "desktop",
      providerRef: path.join(options.root, "desktop-computers", key),
    };
  }

  function screen() {
    if (!options.screen)
      throw new HostScreenError("Screen control is not available on this computer.");
    return options.screen;
  }

  async function* dispatch(
    input: HostComputerRequest,
    context: AdapterContext,
  ): AsyncIterable<unknown> {
    const computer = ref(input.botId);
    const scope = {
      botId: input.botId,
      runId: input.runId,
      signal: context.signal,
      ...("botName" in input ? { botName: input.botName } : {}),
    };
    switch (input.method) {
      case "browserEgressStatus":
        yield (await options.browserEgressStatus?.(input)) ?? null;
        break;
      case "browserEgress":
        if (!options.browserEgress) throw new Error("Browser routing is unavailable");
        await options.browserEgress(input, context.signal);
        break;
      case "localMcp":
        if (!options.localMcp)
          throw new LocalMcpError("Local tool servers are not available on this computer.");
        yield await options.localMcp(input, context.signal);
        break;
      case "screenSession":
        yield (await screen().liveSession?.(
          input.liveGrant,
          context.signal,
          input.switchTo,
          input.botName,
        )) ?? null;
        break;
      case "screenCheck":
        yield screen().hasLiveGrant?.(input.liveGrant, input.app) === true;
        break;
      case "screenWatch": {
        const frames = screen().watch?.(
          { ...scope, snapshot: input.snapshot, liveGrant: input.liveGrant },
          input.app,
        );
        if (frames) yield* frames;
        break;
      }
      case "screenObserve":
        yield await screen().observe(
          input.liveGrant ? { ...scope, live: true, liveGrant: input.liveGrant } : scope,
          input.app,
          {
            query: input.query,
          },
        );
        break;
      case "screenAct": {
        const error = screenTargetError(input.actions);
        if (error) throw new InvalidScreenTargetError(error);
        yield await screen().act(
          { ...scope, snapshot: input.snapshot, liveGrant: input.liveGrant },
          input.app,
          input.actions,
        );
        break;
      }
      case "environment":
        yield await provider.environment();
        break;
      case "provision": {
        const result = await provider.provision({ botId: computer.botId, homePath: "" }, context);
        yield { ...result, botId: input.botId, providerRef: `host:${computer.botId}` };
        break;
      }
      case "isRunning":
        yield await provider.isRunning(computer, context);
        break;
      case "prepare":
        await provider.prepare(computer, context);
        yield null;
        break;
      case "execute":
        if (!(await provider.isRunning(computer, context)))
          throw new Error("Local computer stopped");
        yield* provider.execute(computer, input.command, context);
        break;
      case "workspaceDirectories":
        yield await provider.workspaceDirectories(computer, input.directories, context);
        break;
      case "cancelRunWork":
        await provider.cancelRunWork(computer, computer.id, input.targetRunId, context);
        for (const [controller, work] of active) {
          if (
            work?.method === "execute" &&
            work.botId === input.botId &&
            work.runId === input.targetRunId
          )
            controller.abort();
        }
        yield null;
        break;
      case "listFiles":
        yield await provider.listFiles(computer, input.path, context);
        break;
      case "readFile":
        yield Buffer.from(
          await provider.readFile(computer, input.path, context, {
            maxBytes: input.maxBytes ?? HOST_COMPUTER_MAX_FILE_BYTES,
          }),
        ).toString("base64");
        break;
      case "writeFile":
        await provider.writeFile(computer, {
          ...input.file,
          content: Buffer.from(input.file.content, "base64"),
        });
        yield null;
        break;
      case "exportWorkspace":
        for await (const file of provider.exportWorkspace(computer)) {
          if (file.content.byteLength > HOST_COMPUTER_MAX_FILE_BYTES)
            throw new SandboxFileTooLargeError(HOST_COMPUTER_MAX_FILE_BYTES);
          yield { ...file, content: Buffer.from(file.content).toString("base64") };
        }
        break;
      case "snapshot":
        yield await provider.snapshot(computer, context);
        break;
      case "stop":
      case "destroy":
        for (const [controller, work] of active) {
          if (work?.botId === input.botId && controller.signal !== context.signal)
            controller.abort();
        }
        if (input.method === "destroy") await provider.destroy(computer, context);
        else await provider.stop(computer, context);
        yield null;
        break;
    }
  }

  function abortAll() {
    for (const controller of active.keys()) controller.abort();
    for (const pool of Object.values(separateRequests)) {
      for (const controller of pool.active) controller.abort();
    }
    provider.cancelAllCommands();
  }

  return {
    isEnabled: () => admission === "enabled",
    isDisabled: () => admission === "disabled",
    /** Decline new requests without revoking work already admitted. */
    pause() {
      if (admission === "enabled") admission = "paused";
    },
    setEnabled(value: boolean) {
      admission = value ? "enabled" : "disabled";
      if (!value) abortAll();
    },
    close() {
      admission = "disabled";
      abortAll();
    },
    /** Reserves a slot before the request body arrives, or null when execution capacity is full. */
    begin(pool: ReturnType<typeof hostComputerRequestPool> = "command"): HostComputerCall | null {
      const separate = pool === "command" ? undefined : separateRequests[pool];
      // Keep four bounded slots for cancellation and shutdown when commands fill execution capacity.
      if (separate ? separate.active.size >= separate.limit : active.size >= 20) return null;
      const controller = new AbortController();
      if (separate) separate.active.add(controller);
      else active.set(controller, undefined);
      const signal = controller.signal;
      const abort = () => controller.abort();
      return {
        signal,
        abort,
        end: () => {
          if (separate) separate.active.delete(controller);
          else active.delete(controller);
        },
        async run(input, sink) {
          const parsed = hostComputerRequest.safeParse(input);
          if (!parsed.success || pool !== hostComputerRequestPool(parsed.data)) return "invalid";
          const lifecycle = isHostComputerLifecycle(parsed.data);
          if (signal.aborted || admission === "disabled" || (admission === "paused" && !lifecycle))
            return "disabled";
          if (!separate) {
            if (!lifecycle && active.size > 16) return "busy";
            active.set(controller, {
              botId: parsed.data.botId,
              runId: parsed.data.runId,
              method: parsed.data.method,
            });
          }
          const deadline =
            parsed.data.method === "browserEgress"
              ? undefined
              : setTimeout(abort, hostComputerDeadlineMs(parsed.data));
          deadline?.unref();
          sink.open();
          // Quiet commands must keep clients and intermediaries from timing out between frames.
          const heartbeat = setInterval(() => {
            if (!signal.aborted) void Promise.resolve(sink.write({ heartbeat: true })).catch(abort);
          }, 30_000);
          heartbeat.unref();
          try {
            const context: AdapterContext = {
              operationId: "desktop-host",
              traceId: "desktop-host",
              spaceId: "local",
              userId: "local",
              runId: parsed.data.runId,
              signal,
            };
            for await (const value of dispatch(parsed.data, context)) {
              if (signal.aborted) break;
              await sink.write({ value });
            }
            if (!signal.aborted) await sink.write({ done: true });
          } catch (error) {
            if (!signal.aborted)
              await Promise.resolve(sink.write({ error: hostComputerErrorMessage(error) })).catch(
                () => undefined,
              );
          } finally {
            clearTimeout(deadline);
            clearInterval(heartbeat);
          }
          return "finished";
        },
      };
    },
  };
}

class InvalidScreenTargetError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}

/** Only messages that reveal nothing beyond the caller's own request leave this computer. */
function hostComputerErrorMessage(error: unknown) {
  if (
    error instanceof InvalidScreenTargetError ||
    error instanceof HostScreenError ||
    error instanceof LocalMcpError ||
    error instanceof BrowserEgressRefusedError
  )
    return error.message;
  if (error instanceof SandboxFileTooLargeError)
    return hostComputerFileTooLargeMessage(error.maxBytes);
  if (error instanceof WorkspacePathError) return error.message;
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
    return "computer file not found";
  return "Local computer operation failed";
}
