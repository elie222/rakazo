import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
} from "@rakazo/adapter-kit";
import { DEFAULT_THINKING_LEVEL } from "@rakazo/contracts";
import { abortableDelay, clampCatalogThinkingLevel, errorMessage, pollUntil } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { isTerminatingReplyResult, terminatingReplyText } from "../../approvals/approval-effect.js";
import { cliEnv, privateFolder } from "../../cli-models/cli-process.js";
import type { PersonalCliAccessCheck } from "../../cli-models/personal-access.js";
import { deliverFinishedShells } from "../../computers/sandbox/shell-command-stream.js";
import { agentCliModelSeesImages } from "../../models/model-vision.js";
import { sanitizeSensitiveText } from "../pi/pi-runtime-errors.js";
import { modelStreamIdleTimeoutMs } from "../pi/pi-runtime-limits.js";
import { createRuntimeModels } from "../pi/pi-runtime-models.js";
import { COMPUTER_MODE_TOOLS } from "../pi/tools/pi-runtime-computer-mode.js";
import type { ToolHost } from "../pi/tools/pi-runtime-tools.js";
import {
  createQueue,
  releaseToolCallBudget,
  toAgentTools,
  toolCallBudgetExceededMessage,
  toolCallBudgetFor,
} from "../pi/tools/pi-runtime-tools.js";
import { fallbackSystemPrompt } from "../runtime.prompt.js";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import type { AcpConnection } from "./acp-connection.js";
import {
  ACP_AUTH_REQUIRED,
  AcpRequestError,
  initializeAcpConnection,
  startAcpAgent,
} from "./acp-connection.js";
import type { WarmAcpEntry } from "./acp-pool.js";
import {
  closeWarmEntry,
  evictWarmConnection,
  parkWarmConnection,
  resolveIdlePoolConfig,
  takeWarmConnection,
} from "./acp-pool.js";
import {
  extractAcpThinkingLevels,
  findAcpConfigOption,
  flattenAcpOptionValues,
} from "./acp-probe.js";
import type { AgentSession } from "./acp-sessions.js";
import {
  claimSession,
  findSession,
  forgetSession,
  isMissingSession,
  keepSession,
  noteReplyElsewhere,
  releaseSession,
  saveSessions,
  sessionKey,
  takeReplyElsewhere,
  trackCompactSupport,
} from "./acp-sessions.js";
import type { ToolServer, ToolServerTool } from "./acp-tool-server.js";
import { contentHash, prepareTurn } from "./acp-turn.js";
import { unknownToolText } from "./acp-turn.prompt.js";

/** The MCP server name the CLI sees Rakazo's tools under. */
export const ACP_TOOL_SERVER = "rakazo";

/**
 * A CLI-run bot has one model, the CLI's, so there is no separate computer mode to switch into:
 * a CLI that passes images on gets the screen tools directly, and one that does not gets none.
 */
const MODE_SWITCH_TOOLS = new Set(["enter_computer_mode", "leave_computer_mode"]);
const SCREEN_TOOLS = new Set([...COMPUTER_MODE_TOOLS, ...MODE_SWITCH_TOOLS]);

/** How many of its own replies a session remembers, to tell them from replies written elsewhere. */
const MAX_REMEMBERED_REPLIES = 200;
/** How long a turn that ends early waits for the CLI to settle its cancelled prompt. */
const CANCEL_GRACE_MS = 3_000;

const agentFolder = privateFolder("rakazo-agent-cli", false);

let toolHostModels: Models | undefined;

type Update = Record<string, unknown>;

type SessionOwner = "chat" | "routine" | "helper" | "parallel";
type SessionRetention = "temporary" | "cached" | "dropped";
type TurnProgress = "preparing" | "sent" | "acknowledged" | "completed";

interface AcpAgentRuntimeOptions {
  accessCheck?: PersonalCliAccessCheck;
}

/**
 * Runs the turns of the deployment model `descriptor` names through that agent CLI over the Agent
 * Client Protocol; every other model keeps running on `fallback`. The CLI runs the bot's loop with
 * its own tools off: it gets Rakazo's instructions as its system prompt and Rakazo's tools through
 * a loopback MCP endpoint, where each call runs the way any Rakazo tool call runs, approvals and
 * pauses included. Rakazo stores and shows the chat as it does for any bot.
 */
export function acpAgentRuntime(
  fallback: AgentRuntime,
  descriptor: AcpAgentDescriptor,
  options: AcpAgentRuntimeOptions = {},
): AgentRuntime {
  const running = new Map<string, AbortController>();
  const runtime: AgentRuntime = {
    describe: () => fallback.describe(),
    async abort(runId) {
      running.get(runId)?.abort();
      await fallback.abort(runId);
    },
    async *run(request, context) {
      if (request.model?.provider !== descriptor.id) {
        yield* fallback.run(request, context);
        return;
      }
      const queue = createQueue();
      const controller = new AbortController();
      running.set(request.runId, controller);
      const signal = context?.signal
        ? AbortSignal.any([context.signal, controller.signal])
        : controller.signal;
      const turn = runAcpTurn(descriptor, request, context, signal, queue.push, options).then(
        () => queue.close(),
        (error: unknown) => queue.fail(error instanceof Error ? error : new Error(String(error))),
      );
      let started = false;
      let failure: unknown;
      try {
        for await (const event of queue.iterate()) {
          started = true;
          yield event;
        }
      } catch (error) {
        failure = error;
      } finally {
        // The consumer stops reading at a pause or a stop; the CLI goes with it.
        controller.abort();
        await turn;
        if (running.get(request.runId) === controller) running.delete(request.runId);
      }
      if (failure === undefined) return;
      // A turn the CLI failed before it produced anything moves to the person's backup model,
      // as a failed model call does in the runtime this one wraps. Using its own tools is not a
      // model failure.
      const [backup, ...rest] = request.fallbackModels ?? [];
      if (
        request.compactSession ||
        started ||
        context?.signal?.aborted ||
        failure instanceof OwnToolUseError ||
        !backup ||
        !request.resolveFallbackModel
      ) {
        throw failure;
      }
      getLogger().warn("The agent CLI failed; trying the backup model", {
        agent: descriptor.id,
        error: failure,
      });
      const model = await request.resolveFallbackModel(
        backup.provider,
        backup.id,
        backup.connectionId,
      );
      await request.onModelChange?.(model.provider, model.id);
      yield* runtime.run({ ...request, model, fallbackModels: rest }, context);
    },
  };
  return runtime;
}

/** The CLI used a tool of its own, which Rakazo keeps off. */
class OwnToolUseError extends Error {}

class TurnAborted extends Error {}

async function runAcpTurn(
  descriptor: AcpAgentDescriptor,
  request: AgentRunRequest,
  context: Partial<AdapterContext> | undefined,
  signal: AbortSignal,
  push: (event: AgentRuntimeEvent) => void,
  options: AcpAgentRuntimeOptions,
): Promise<void> {
  const refusal = options.accessCheck
    ? await options.accessCheck()
    : `${descriptor.label} runs only inside the Rakazo API and worker.`;
  if (refusal) throw new Error(refusal);
  signal.throwIfAborted();

  // A helper call (a summary, a check, a page revision, a meeting answer) is not a chat turn: it
  // gets a session of its own that is deleted afterwards, and leaves the chat's session alone.
  // Chat turns are answers or background helper runs, and always have tools.
  const oneShot =
    request.tools.length === 0 ||
    (request.usageOperationKind !== "answer" && request.usageOperationKind !== "subagent");
  const chatKey = sessionKey(descriptor.id, request.botId, request.threadId);
  // A routine beside the chat reads only its recent messages, so it neither needs nor grows the
  // chat's session. It keeps one of its own for its run only while it waits for approval.
  const besideChat = request.recentRoutineHistory === true;
  let routine: { session: AgentSession; host: ToolHost } | undefined;
  const key = besideChat
    ? sessionKey(descriptor.id, request.botId, `${request.threadId}:${request.runId}`)
    : chatKey;
  const cwd = join(
    agentFolder(),
    createHash("sha256").update(`${descriptor.id}\0${request.botId}`).digest("hex").slice(0, 24),
  );
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const poolConfig = resolveIdlePoolConfig(descriptor.idlePool);
  let files: string | undefined;

  const toolBudget = toolCallBudgetFor(request.runId, 0);
  let connection: AcpConnection | undefined;
  let activeToolServer: ToolServer | undefined;
  let sessionId: string | undefined;
  let parkedWarm = false;
  let activeConfigHash = "";
  const activeModelId = request.model.id;
  const activeThinkingLevel =
    request.model.thinkingLevel ?? (request.model.reasoning === false ? "off" : "");
  let takesImages = false;
  let cancelled = false;
  const turnState: { progress: TurnProgress; inFlight?: Promise<Update> } = {
    progress: "preparing",
  };
  let replyText = "";
  let retention: SessionRetention = "temporary";
  /** The final reply a tool that ends the turn carries. */
  let terminatedReply: string | undefined;
  let violation: Error | undefined;
  /** How the CLI removes a session, where it can. */
  let endSession: string | undefined;
  const cancelTurn = () => {
    if (cancelled || !connection || !sessionId) return;
    cancelled = true;
    connection.notify("session/cancel", { sessionId });
  };
  // Two turns of one chat at once (a group chat can run several) must not share a session: the
  // second gets one of its own from the chat history, removed afterwards like a helper's.
  const owner: SessionOwner = oneShot
    ? "helper"
    : !claimSession(key)
      ? "parallel"
      : besideChat
        ? "routine"
        : "chat";
  const claimed = owner === "chat" || owner === "routine";
  // Taken as the turn starts: only replies written before then can be in its history.
  const includeOwnReplies = claimed && takeReplyElsewhere(key);
  const known = claimed ? findSession(key) : undefined;
  // The model the CLI runs must see images too: a separate computer-use model, which a run may also
  // have, is not one this runtime switches to.
  const seesImages = agentCliModelSeesImages(descriptor, request.model.id);
  try {
    const host = toolHost(request, context, signal, push, cancelTurn, toolBudget);
    const agentTools = toAgentTools(
      request.tools.filter(
        (tool) => !(seesImages ? MODE_SWITCH_TOOLS : SCREEN_TOOLS).has(tool.name),
      ),
      host,
    );
    const byName = new Map(agentTools.map((tool) => [tool.name, tool]));
    const ownToolCalls = new Set(
      agentTools.map((tool) => descriptor.toolCallName(ACP_TOOL_SERVER, tool.name)),
    );
    const ownServerPrefix = descriptor.toolCallName(ACP_TOOL_SERVER, "");
    const isOwnServerTool = (name: string) =>
      ownToolCalls.has(name) ||
      (agentTools.length > 0 && ownServerPrefix !== "" && name.startsWith(ownServerPrefix));
    let toolsRunning = 0;
    let quietSince = Date.now();
    let afterTool = false;
    let thinking = false;
    let replaying = false;
    // The CLI may advertise commands before session/new returns its id.
    const compactSupport = new Map<string, boolean>();

    // One call at a time, as Rakazo's tools expect where one call can change what the next acts on
    // or pause the turn.
    let toolsDone: Promise<unknown> = Promise.resolve();
    const callTool = (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
      const call = toolsDone.then(() => runTool(name, args));
      toolsDone = call;
      return call;
    };
    const runTool = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<CallToolResult> => {
      const tool = byName.get(name);
      if (!tool) return errorResult(unknownToolText(name));
      toolsRunning += 1;
      afterTool = true;
      try {
        const id = randomUUID();
        const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
        const validated = validateToolArguments(tool as never, {
          type: "toolCall",
          id,
          name,
          arguments: prepared as never,
        });
        const result = await tool.execute(id, validated, signal);
        let finished: string | undefined;
        await deliverFinishedShells(
          (text) => {
            finished = text;
          },
          host.pendingShells,
          { toolResults: [{ toolName: name, details: result?.details }] },
          signal,
        );
        if (isTerminatingReplyResult(result)) {
          terminatedReply = terminatingReplyText(result) ?? terminatedReply;
        }
        return toolResult(result, finished);
      } catch (error) {
        return errorResult(sanitizeSensitiveText(errorMessage(error)));
      } finally {
        toolsRunning -= 1;
        quietSince = Date.now();
      }
    };

    const isDeniedOwnTool = (name: string | undefined) =>
      name !== undefined && Boolean(descriptor.deniedOwnTools?.has(name));

    const refuse = (reason: string) => {
      violation ??= new OwnToolUseError(
        `${descriptor.label} tried to use its own tools (${reason}), which Rakazo keeps off. The turn was stopped.`,
      );
      cancelTurn();
      // After any answer the agent is owed has gone out.
      setImmediate(() => connection?.stop());
    };

    const onUpdate = (update: Update) => {
      if (replaying) return;
      switch (update.sessionUpdate) {
        case "agent_message_chunk": {
          const text = textOf(update.content);
          if (!text) return;
          if (afterTool) {
            afterTool = false;
            // A later reply supersedes what a turn-ending tool carried.
            terminatedReply = undefined;
            host.modelResponses = (host.modelResponses ?? 0) + 1;
            push({ type: "turn" });
          }
          thinking = false;
          push({ type: "text", text });
          replyText += text;
          return;
        }
        case "agent_thought_chunk": {
          if (!thinking) {
            thinking = true;
            push({ type: "thinking", active: true });
          }
          const text = textOf(update.content);
          if (text) push({ type: "thinking_delta", text });
          return;
        }
        case "tool_call":
        case "tool_call_update": {
          const name = descriptor.reportedToolName
            ? descriptor.reportedToolName(update)
            : typeof update.name === "string"
              ? update.name
              : undefined;
          // Every call the CLI reports must be one of Rakazo's; anything else means its own
          // tools were not off after all.
          if (update.sessionUpdate === "tool_call" || name !== undefined) {
            if (!name || !isOwnServerTool(name)) {
              if (isDeniedOwnTool(name)) return;
              refuse(name ?? "an unnamed tool");
            }
          }
          return;
        }
      }
    };

    const toolDefs: ToolServerTool[] = agentTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown>,
    }));
    const instructionsText = request.instructions || fallbackSystemPrompt(false);
    activeConfigHash = configFingerprint(cwd, instructionsText, toolDefs);

    const turnHandlers = {
      onNotification(method: string, params: Record<string, unknown>) {
        if (method !== "session/update") return;
        const update = params.update as Update | undefined;
        if (update?.sessionUpdate === "available_commands_update") {
          trackCompactSupport(compactSupport, params.sessionId, update.availableCommands);
          return;
        }
        if (params.sessionId === sessionId) {
          if (turnState.inFlight) turnState.progress = "acknowledged";
          if (update && typeof update === "object") onUpdate(update);
        }
      },
      async onRequest(method: string, params: Record<string, unknown>) {
        if (method === "session/request_permission") {
          if (
            !sessionId ||
            params.sessionId !== sessionId ||
            !turnState.inFlight ||
            cancelled ||
            signal.aborted ||
            violation
          ) {
            return { outcome: { outcome: "cancelled" } };
          }
          const toolCall = (params.toolCall ?? {}) as Update;
          const reqName = descriptor.reportedToolName
            ? descriptor.reportedToolName({ ...toolCall, sessionUpdate: "tool_call" })
            : typeof toolCall.name === "string"
              ? toolCall.name
              : typeof toolCall.title === "string"
                ? toolCall.title
                : undefined;
          if (reqName && isOwnServerTool(reqName)) {
            const options = Array.isArray(params.options)
              ? params.options.filter(
                  (option): option is { kind?: unknown; optionId: string } =>
                    typeof option === "object" &&
                    option !== null &&
                    typeof (option as Record<string, unknown>).optionId === "string",
                )
              : [];
            const allow =
              options.find((option) => option.kind === "allow_once") ??
              options.find((option) => option.kind === "allow_always");
            if (allow) {
              return { outcome: { outcome: "selected", optionId: allow.optionId } };
            }
          }
          if (isDeniedOwnTool(reqName)) {
            return { outcome: { outcome: "cancelled" } };
          }
          refuse(String(toolCall.name ?? toolCall.title ?? "a permission request"));
          return { outcome: { outcome: "cancelled" } };
        }
        throw new AcpRequestError(method, -32601, "Method not found");
      },
    };

    const hasTools = toolDefs.length > 0;
    let warm: WarmAcpEntry | undefined;
    if (owner === "chat" && poolConfig) {
      const candidate = takeWarmConnection(key);
      if (candidate) {
        if (
          known &&
          candidate.sessionId === known.id &&
          candidate.cwd === cwd &&
          candidate.configHash === activeConfigHash &&
          candidate.modelId === activeModelId &&
          candidate.thinkingLevel === activeThinkingLevel &&
          Boolean(candidate.toolServer) === hasTools &&
          candidate.connection.isAlive()
        ) {
          warm = candidate;
        } else {
          await closeWarmEntry(candidate);
        }
      }
    }

    let agent: AcpConnection;
    let session: AgentSession | undefined;
    let step: <T>(work: Promise<T>) => Promise<T>;

    if (warm) {
      agent = warm.connection;
      connection = agent;
      activeToolServer = warm.toolServer;
      files = warm.files;
      sessionId = warm.sessionId;
      retention = "cached";
      endSession = warm.endSession;
      takesImages = warm.takesImages;
      session = known;
      agent.setHandlers(turnHandlers);
      activeToolServer?.setCall(callTool);
      step = <T>(work: Promise<T>) =>
        awaitStep(work, agent, signal, descriptor, () => ({
          quiet: toolsRunning === 0,
          since: Math.max(quietSince, agent.lastHeardAt()),
        }));
      getLogger().info("Reusing warm agent CLI connection", {
        agent: descriptor.id,
        sessionId,
      });
    } else {
      files = await mkdtemp(join(tmpdir(), "rakazo-agent-cli-turn-"));
      activeToolServer = toolDefs.length
        ? // The MCP server code loads only for a turn that serves tools, never at startup.
          await (await import("./acp-tool-server.js")).startToolServer(
            ACP_TOOL_SERVER,
            toolDefs,
            callTool,
          )
        : undefined;
      const mcpServers = activeToolServer ? [activeToolServer.entry] : [];

      const launch = await descriptor.launch({
        cwd,
        files,
        instructions: instructionsText,
        toolServer: ACP_TOOL_SERVER,
        env: cliEnv(process.env),
      });
      signal.throwIfAborted();
      agent = startAcpAgent(
        descriptor.command,
        launch.args,
        { cwd, env: launch.env },
        turnHandlers,
      );
      connection = agent;
      step = <T>(work: Promise<T>) =>
        awaitStep(work, agent, signal, descriptor, () => ({
          quiet: toolsRunning === 0,
          since: Math.max(quietSince, agent.lastHeardAt()),
        }));

      const initialized = await initializeAcpConnection(agent, descriptor.label, step);
      const { capabilities, sessionCapabilities } = initialized;
      takesImages = Boolean((capabilities.promptCapabilities as Update | undefined)?.image);
      endSession = initialized.endSession;

      const sessionMeta = descriptor.sessionMeta?.({
        instructions: instructionsText,
        // Named only when this turn has one, so the CLI never looks for a server it was not given.
        ...(activeToolServer ? { toolServer: ACP_TOOL_SERVER } : {}),
      });
      const sessionParams = sessionMeta ? { _meta: sessionMeta } : {};
      // A session continues where the CLI can resume or load it; otherwise the chat starts over.
      session =
        known && (sessionCapabilities.resume || capabilities.loadSession) ? known : undefined;
      let opened: Update | undefined;
      if (session) {
        const resume = { sessionId: session.id, cwd: session.cwd, mcpServers, ...sessionParams };
        try {
          if (sessionCapabilities.resume) {
            opened = await step(agent.request<Update>("session/resume", resume));
          } else {
            // Loading replays the session's history as updates; Rakazo already shows it.
            replaying = true;
            opened = await step(agent.request<Update>("session/load", resume));
          }
          sessionId = session.id;
          retention = "cached";
        } catch (error) {
          // The CLI no longer has the session; anything else ends the turn.
          if (!isMissingSession(error, descriptor)) throw error;
          getLogger().warn("The agent CLI could not continue its session; starting a new one", {
            agent: descriptor.id,
            error: error.message,
          });
          session = undefined;
        } finally {
          replaying = false;
        }
      }
      if (known && !session) {
        forgetSession(key);
        evictWarmConnection(key);
      }
      if (!session) {
        opened = await step(
          agent.request<Update>("session/new", { cwd, mcpServers, ...sessionParams }),
        );
        if (typeof opened.sessionId !== "string") {
          throw new Error(`${descriptor.label} did not start a session.`);
        }
        sessionId = opened.sessionId;
      }
      const activeSessionIdForConfig = sessionId!;
      const configOptions = await selectModel(
        agent,
        activeSessionIdForConfig,
        opened,
        request.model.id,
        descriptor,
        step,
      );
      await selectThinkingLevel(
        agent,
        activeSessionIdForConfig,
        configOptions,
        request.model.thinkingLevel,
        request.model.reasoning,
        step,
      );
    }
    const activeSessionId = sessionId!;

    const fresh = !session;
    const current: AgentSession = session ?? {
      id: activeSessionId,
      cwd,
      seen: new Set(),
      imaged: new Map(),
      context: new Set(),
      replies: new Set(),
      usedAt: Date.now(),
    };
    const compact = request.compactSession;
    current.canCompact = compactSupport.get(activeSessionId) ?? current.canCompact;
    if (compact && (owner !== "chat" || fresh || !current.canCompact)) {
      const text = "This session doesn’t offer compaction.";
      push({ type: "text", text });
      push({ type: "done", text });
      return;
    }
    if (compact && includeOwnReplies) noteReplyElsewhere(key);
    const turn = await prepareTurn(
      request,
      current,
      fresh,
      includeOwnReplies || besideChat,
      seesImages && takesImages,
    );
    if (turn.leftOut) {
      getLogger().warn("The agent CLI does not take images; the message's images were left out", {
        agent: descriptor.id,
        images: turn.leftOut,
      });
    }
    current.usedAt = Date.now();
    if (besideChat) routine = { session: current, host };
    else if (owner === "chat") {
      keepSession(key, current);
      retention = "cached";
    }

    const send = async (prompt: Update[]) => {
      const prompting = agent.request<Update>("session/prompt", {
        sessionId: activeSessionId,
        prompt,
      });
      turnState.inFlight = prompting;
      // Follow-up prompts for shell results do not reset acknowledgement of the message.
      if (turnState.progress === "preparing") turnState.progress = "sent";
      try {
        return await step(prompting);
      } catch (error) {
        if (violation) throw violation;
        throw error;
      } finally {
        if (turnState.inFlight === prompting) turnState.inFlight = undefined;
      }
    };
    let response = await send(turn.blocks);
    // Shell commands still running when the CLI ended its turn report back, as between steps.
    while (!violation && !cancelled && host.pendingShells.length) {
      let finished: string | undefined;
      await deliverFinishedShells(
        (text) => {
          finished = text;
        },
        host.pendingShells,
        { toolResults: [] },
        signal,
      );
      if (!finished) break;
      await reportUsage(request, descriptor, response.usage, push);
      afterTool = true;
      response = await send([{ type: "text", text: finished }]);
    }
    if (violation) throw violation;
    const stopReason = response.stopReason;
    // The CLI did the model work whatever the stop, so its usage is recorded first.
    await reportUsage(request, descriptor, response.usage, push);
    if (stopReason === "refusal") throw new Error(`${descriptor.label} refused to answer.`);
    if (stopReason === "max_tokens") {
      throw new Error(`${descriptor.label} reached its output limit before it finished.`);
    }
    if (stopReason === "max_turn_requests") {
      throw new Error(
        `${descriptor.label} reached its limit of steps in one turn before it finished.`,
      );
    }
    // Only a finished turn, or one Rakazo cancelled itself, is complete.
    if (stopReason !== "end_turn" && !(stopReason === "cancelled" && cancelled)) {
      throw new Error(`${descriptor.label} stopped the turn before it finished.`);
    }
    // A call the CLI was cancelled during still settles its result, which may carry the reply.
    await toolsDone;
    // The same endings as a turn in the runtime this one wraps.
    // As there, a turn that refused calls past its limit and still gave no answer ends with the
    // limit message.
    const budgetStopped =
      toolBudget.exceeded ||
      ((toolBudget.refused ?? 0) > 0 &&
        !host.pausePending &&
        !terminatedReply &&
        !replyText.trim());
    const ending = budgetStopped
      ? toolCallBudgetExceededMessage(toolBudget.limit)
      : !host.pausePending && terminatedReply
        ? terminatedReply
        : !host.pausePending && !replyText.trim() && !request.allowSilentEmpty
          ? compact
            ? "Compaction finished."
            : request.emptyResponseText?.trim() || "No response. Try again."
          : undefined;
    if (ending) {
      const text = replyText.trim() ? `\n\n${ending}` : ending;
      push({ type: "text", text });
      replyText += text;
    }
    current.canCompact = compactSupport.get(activeSessionId) ?? current.canCompact;
    turnState.progress = "completed";
    // So the chat's session can tell its own replies from those written elsewhere.
    if (replyText.trim()) {
      current.replies.add(contentHash(replyText.trim()));
      // The newest replies are the ones the chat's history still holds.
      while (current.replies.size > MAX_REMEMBERED_REPLIES) {
        current.replies.delete(current.replies.values().next().value!);
      }
      if (owner === "chat") saveSessions();
    }
    // Helpers read the answer from here.
    push(replyText.trim() ? { type: "done", text: replyText } : { type: "done" });
  } catch (error) {
    const aborted = error instanceof TurnAborted || (signal.aborted && !violation);
    // A failed prompt can leave the CLI short of the chat history. On cancellation an update
    // confirms it received the message, so that session can still continue.
    if (
      claimed &&
      !request.compactSession &&
      turnState.progress !== "preparing" &&
      (!aborted || turnState.progress === "sent")
    ) {
      forgetSession(key);
      retention = "dropped";
    }
    if (aborted) return;
    if (violation) throw violation;
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(descriptor.notInstalled);
    }
    if (error instanceof AcpRequestError && error.code === ACP_AUTH_REQUIRED) {
      // Shaped like a provider's 401 so the run's error is shown as a sign-in problem.
      throw new Error(
        `${descriptor.label} API error (401): ${descriptor.label} on this server is not signed in.${descriptor.signIn ? ` ${descriptor.signIn}` : ""}`,
      );
    }
    if (error instanceof AcpRequestError) {
      throw new Error(`${descriptor.label} error: ${sanitizeSensitiveText(error.message)}`);
    }
    throw error;
  } finally {
    if (besideChat) {
      if (routine?.host.pausePending) {
        keepSession(key, routine.session);
        if (claimed && retention !== "dropped") retention = "cached";
      } else {
        forgetSession(key);
        retention = "dropped";
      }
    }
    releaseToolCallBudget(request.runId, false);
    // A turn that ended before sending its message leaves the note for the next one.
    if (includeOwnReplies && turnState.progress === "preparing") noteReplyElsewhere(key);
    // A turn beside the chat's own wrote a reply its session never saw; the next turn sends it.
    // A routine may have written to the chat, an approval card say, even when it never replied.
    if (
      (besideChat && turnState.progress !== "preparing") ||
      (owner === "parallel" && turnState.progress === "completed")
    ) {
      noteReplyElsewhere(chatKey);
    }
    let inFlightSettled = false;
    if (connection) {
      // Give a cancelled turn a moment to settle so the CLI saves the session cleanly.
      if (turnState.inFlight && sessionId) {
        if (!cancelled) connection.notify("session/cancel", { sessionId });
        const grace = new AbortController();
        const settled = await Promise.race([
          bestEffort("Settle the agent CLI's cancelled prompt", turnState.inFlight),
          abortableDelay(CANCEL_GRACE_MS, grace.signal),
        ]);
        grace.abort();
        inFlightSettled = Boolean(settled && typeof settled === "object");
        // The CLI did the model work even when the turn ended at a pause or a stop.
        await bestEffort(
          "Record the agent CLI's usage",
          reportUsage(request, descriptor, (settled as Update | undefined)?.usage, push),
        );
      }
      const canPark =
        Boolean(poolConfig) &&
        owner === "chat" &&
        retention === "cached" &&
        !violation &&
        !signal.aborted &&
        connection.isAlive() &&
        Boolean(sessionId) &&
        Boolean(files) &&
        (!turnState.inFlight || inFlightSettled);
      if (canPark) {
        parkedWarm = parkWarmConnection(
          descriptor.id,
          key,
          {
            connection,
            toolServer: activeToolServer,
            files: files!,
            sessionId: sessionId!,
            cwd,
            configHash: activeConfigHash,
            modelId: activeModelId,
            thinkingLevel: activeThinkingLevel,
            takesImages,
            endSession,
          },
          poolConfig!,
        );
        if (parkedWarm) {
          getLogger().info("Parked warm agent CLI connection", {
            agent: descriptor.id,
            sessionId,
            idleMs: poolConfig!.idleMs,
          });
        }
      }
      if (!parkedWarm) {
        // A helper's or a parallel turn's session, or one never kept, is removed however the turn ended.
        if (retention !== "cached" && sessionId && endSession) {
          const ending = bestEffort(
            "Remove the agent CLI's helper session",
            connection.request(endSession, { sessionId }),
          );
          const waited = new AbortController();
          await Promise.race([ending, abortableDelay(CANCEL_GRACE_MS, waited.signal)]);
          waited.abort();
        }
        connection.stop();
      }
    }
    if (!parkedWarm) {
      await activeToolServer?.close();
    }
    // Only once the CLI is gone or safely parked may the chat's next turn continue its session.
    if (claimed) releaseSession(key);
    if (!parkedWarm && files) {
      await bestEffort(
        "Remove the agent CLI's turn files",
        rm(files, { recursive: true, force: true }),
      );
    }
  }
}

/** Waits for one exchange with the CLI, failing when it exits, goes quiet, or the turn stops. */
async function awaitStep<T>(
  work: Promise<T>,
  agent: AcpConnection,
  signal: AbortSignal,
  descriptor: AcpAgentDescriptor,
  activity: () => { quiet: boolean; since: number },
): Promise<T> {
  const idleMs = modelStreamIdleTimeoutMs();
  const done = new AbortController();
  let onAbort: (() => void) | undefined;
  // A long silence while no tool is running means the CLI is stuck. The watch ends with the step.
  const stalled =
    idleMs > 0
      ? pollUntil(
          () => {
            if (done.signal.aborted) return true;
            const { quiet, since } = activity();
            return quiet && Date.now() - since > idleMs;
          },
          {
            intervalMs: Math.min(1_000, idleMs),
            timeoutMs: Number.POSITIVE_INFINITY,
            waitingFor: "the agent CLI to go quiet",
          },
        ).then(() => {
          if (!done.signal.aborted) {
            throw new Error(`${descriptor.label} stopped responding. Try again.`);
          }
          return new Promise<never>(() => {});
        })
      : new Promise<never>(() => {});
  try {
    return await Promise.race([
      work,
      agent.exited.then((reason) => {
        const stderr = sanitizeSensitiveText(agent.stderrTail()).slice(-500);
        throw signal.aborted
          ? new TurnAborted()
          : (reason as NodeJS.ErrnoException).code === "ENOENT"
            ? reason
            : new Error(
                `${descriptor.label} ${reason.message} before it finished.${stderr ? ` ${stderr}` : ""}`,
              );
      }),
      stalled,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new TurnAborted());
        if (signal.aborted) onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    done.abort();
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Chooses the deployment model when the CLI offers a model choice for the session. */
async function selectModel(
  agent: AcpConnection,
  sessionId: string,
  opened: Update | undefined,
  modelId: string,
  descriptor: AcpAgentDescriptor,
  step: <T>(work: Promise<T>) => Promise<T>,
): Promise<unknown> {
  const choice = findAcpConfigOption(opened?.configOptions, "model");
  // Running on whatever the CLI defaults to would spend the plan on a model nobody chose.
  if (!choice) throw new Error(`${descriptor.label} offers no model choice for its sessions.`);
  if (choice.currentValue === modelId) return opened?.configOptions;
  const values = flattenAcpOptionValues(choice.options);
  if (values.length && !values.includes(modelId)) {
    throw new Error(
      `${descriptor.label} on this server has no model "${modelId}". Set PI_DEFAULT_MODEL to one of: ${values.slice(0, 20).join(", ")}${values.length > 20 ? `, and ${values.length - 20} more the CLI lists` : ""}.`,
    );
  }
  const updated = await step(
    agent.request<Update>("session/set_config_option", {
      sessionId,
      configId: choice.id,
      value: modelId,
    }),
  );
  // Only trust configOptions returned for the newly selected model; never reuse the prior model's.
  return Array.isArray(updated?.configOptions) ? updated.configOptions : undefined;
}

/** Sets the session's thinking effort when the CLI exposes a `thought_level` config option. */
async function selectThinkingLevel(
  agent: AcpConnection,
  sessionId: string,
  configOptions: unknown,
  thinkingLevel: AgentRunRequest["model"]["thinkingLevel"],
  reasoning: AgentRunRequest["model"]["reasoning"],
  step: <T>(work: Promise<T>) => Promise<T>,
): Promise<void> {
  const choice = findAcpConfigOption(configOptions, "thought_level");
  if (!choice || typeof choice.id !== "string") return;
  const values = extractAcpThinkingLevels(configOptions);
  if (values.length === 0) return;
  const requested = thinkingLevel ?? (reasoning === false ? "off" : DEFAULT_THINKING_LEVEL);
  const target = values.includes(requested)
    ? requested
    : clampCatalogThinkingLevel(requested, values);
  if (!target || choice.currentValue === target) return;
  await step(
    agent.request("session/set_config_option", {
      sessionId,
      configId: choice.id,
      value: target,
    }),
  );
}

/** Usage is reported only when the CLI gives it; the plan pays, so its cost is unknown. */
async function reportUsage(
  request: AgentRunRequest,
  descriptor: AcpAgentDescriptor,
  raw: unknown,
  push: (event: AgentRuntimeEvent) => void,
): Promise<void> {
  if (!raw || typeof raw !== "object") return;
  const usage = raw as Record<string, unknown>;
  const count = (name: string) =>
    typeof usage[name] === "number" ? (usage[name] as number) : null;
  const event: Extract<AgentRuntimeEvent, { type: "usage" }> = {
    type: "usage",
    provider: descriptor.id,
    model: request.model.id,
    callId: randomUUID(),
    operationKind: request.usageOperationKind ?? "answer",
    ...(request.model.billing ? { billing: request.model.billing } : {}),
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    cacheReadTokens: count("cachedReadTokens"),
    cacheWriteTokens: count("cachedWriteTokens"),
    reasoningTokens: count("thoughtTokens"),
    totalTokens: count("totalTokens"),
    costUsd: null,
  };
  if (!request.onUsage) {
    push(event);
    return;
  }
  try {
    await request.onUsage(event);
  } catch (error) {
    // As in the runtime this one wraps: the consumer records it instead, and the turn did run.
    push(event);
    throw error;
  }
  push({ ...event, accounted: true });
}

function toolHost(
  request: AgentRunRequest,
  context: Partial<AdapterContext> | undefined,
  signal: AbortSignal,
  push: (event: AgentRuntimeEvent) => void,
  abortTurn: () => void,
  toolCallBudget: ReturnType<typeof toolCallBudgetFor>,
): ToolHost {
  // Tools never call a model through the host; the CLI is the model.
  toolHostModels ??= createRuntimeModels();
  const model = {
    id: request.model.id,
    name: request.model.id,
    api: "acp",
    provider: request.model.provider,
    baseUrl: "",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
  } as Model<Api>;
  return {
    queue: { push, fail: () => {}, close: () => {}, iterate: () => ({}) as never },
    context,
    request,
    activeModel: {
      config: request.model,
      models: toolHostModels,
      model,
      cardMaxTokens: 0,
      apiKey: undefined,
    },
    models: toolHostModels,
    model,
    apiKey: undefined,
    toolCallBudget,
    toolCallSeq: { value: 0 },
    providerToolCallIds: new Map(),
    abortTurn,
    signal,
    pausePending: false,
    pendingShells: [],
    modelResponses: 0,
  };
}

function textOf(content: unknown): string {
  const block = content as { type?: unknown; text?: unknown } | undefined;
  return block?.type === "text" && typeof block.text === "string" ? block.text : "";
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function toolResult(result: AgentToolResult<unknown>, finishedShells?: string): CallToolResult {
  const content: CallToolResult["content"] = [];
  for (const part of result?.content ?? []) {
    if (part.type === "text") content.push({ type: "text", text: part.text });
    else if (part.type === "image") {
      content.push({ type: "image", data: part.data, mimeType: part.mimeType });
    }
  }
  if (finishedShells) content.push({ type: "text", text: finishedShells });
  const details = result?.details as { error?: unknown; isError?: unknown } | undefined;
  return {
    content: content.length ? content : [{ type: "text", text: "ok" }],
    ...(details?.error != null || details?.isError === true ? { isError: true } : {}),
  };
}

function configFingerprint(
  cwd: string,
  instructions: string,
  tools: readonly ToolServerTool[],
): string {
  return createHash("sha256").update(JSON.stringify({ cwd, instructions, tools })).digest("hex");
}
