import type { Agent, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Context, JsonValue, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentSteeringMessage } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import {
  isTerminatingReplyResult,
  terminatingReplyText,
  uncertainEffectResult,
} from "../../approvals/approval-effect.js";
import { directoryWithMessageOrigin } from "../../devices/tools/list-devices.prompt.js";
import { LIST_DEVICES } from "../../devices/tools/list-devices.tool-definition.js";
import {
  midTaskMessageFromPrompt,
  midTaskMessagePrompt,
} from "../../runs/assembly/run-replies.prompt.js";
import {
  isAnsweredOnResumeCall,
  isAnsweredOnResumeResult,
} from "../../runs/turn/answered-on-resume.js";
import { runToolCallIds } from "../../runs/turn/tool-call-ids.js";
import {
  directoryScriptChild,
  restoreTurnCheckpoint,
  savedMessageFilter,
  unresolvedTurnCheckpointCalls,
  withoutDirectoryInputs,
} from "../../runs/turn/turn-checkpoint.js";
import { neutralizeSpeakerLabels } from "../context/history-speakers.js";
import { TOOL_RESULT_UNAVAILABLE } from "../context/tool-result-recovery.prompt.js";
import { fallbackSystemPrompt, withInitialSteering } from "../runtime.prompt.js";
import { sanitizeError } from "./pi-runtime-errors.js";
import {
  HISTORY_ASSISTANT,
  isHistoryReply,
  NO_USAGE,
  speakerText,
  toHistory,
  toPiImages,
  withoutSteeringMessages,
} from "./pi-runtime-history.js";
import { thinkingLevelFor } from "./pi-runtime-models.js";
import type { TurnOutput } from "./pi-runtime-output.js";
import type { PiSessionHandle, PiSessionRecorder } from "./pi-session.js";
import { savedScriptFailure } from "./tools/code-mode/code-mode.tool-definition.js";
import type { ToolHost } from "./tools/pi-runtime-tools.js";
import { agentToolDefinitions } from "./tools/pi-runtime-tools.js";
import { ToolUnavailableError } from "./tools/pi-runtime-use-tool.js";
import { omitRunContent } from "./usage/pi-telemetry.js";

// Add the fact only to the provider copy, after budgeting, recovery and checkpoint selection.
function projectMessageOrigin(
  { toolCallId, devices }: NonNullable<ToolHost["directDirectory"]>,
  sourceDeviceId: string,
) {
  const text = directoryWithMessageOrigin(devices, sourceDeviceId);
  if (!text) return;
  const original = JSON.stringify({ devices });
  return (context: Context): Context => ({
    ...context,
    messages: context.messages.map((message) => {
      if (message.role !== "toolResult" || message.toolCallId !== toolCallId || message.isError)
        return message;
      const [first, ...rest] = message.content;
      if (first?.type !== "text" || first.text !== original) return message;
      return { ...message, content: [{ ...first, text }, ...rest] };
    }),
  });
}

function withoutDirectory<T extends Context>(ctx: T, ids: Set<string>): T {
  const messages = ctx.messages.map(
    (message): Message =>
      message.role === "toolResult" && ids.has(message.toolCallId)
        ? {
            ...message,
            content: [{ type: "text", text: TOOL_RESULT_UNAVAILABLE }],
            details: undefined,
          }
        : message,
  );
  return { ...ctx, messages };
}

export async function preparePiTurn(
  host: ToolHost,
  allTools: AgentTool[],
  sessionRecorder?: PiSessionRecorder,
) {
  const { request, signal, context } = host;
  const toolDefs = request.tools;
  const toolsByAgentName = agentToolDefinitions(toolDefs, request.botId);
  // Replayed calls to tools the model no longer has say so in their results.
  const offeredToolNames = new Set(allTools.map((tool) => tool.name));
  // Tools the run can call but does not list are reached through use_tool, and replay so.
  const deferredToolNames = new Set(
    [...toolsByAgentName.keys()].filter((name) => !offeredToolNames.has(name)),
  );
  const seenSteeringIds: string[] = [];
  const initialSteering = request.claimSteering ? await request.claimSteering([]) : [];
  let hasCurrentImages = Boolean(
    request.currentRunRequiresImageInput ||
      (request.currentTurnImages?.length && !request.currentTurnImageFileFallback) ||
      initialSteering.some((item) => item.images?.length && !item.imageFileFallback),
  );
  seenSteeringIds.push(...initialSteering.map((item) => item.id));
  // A computer-mode checkpoint was written by the computer model; keep its thinking.
  const restored = request.turnCheckpoint
    ? restoreTurnCheckpoint(request.turnCheckpoint, host.activeModel.model)
    : undefined;
  // The history messages this turn's transcript stands for: its prompt and its steering.
  // A steering continuation's source is also one of its steering messages.
  let turnMessageIds =
    request.sourceMessageId &&
    (!restored || restored.turnMessageIds?.[0] === request.sourceMessageId)
      ? new Set([
          request.sourceMessageId,
          ...(restored?.turnMessageIds ?? []),
          ...initialSteering.map((item) => item.messageId),
        ])
      : undefined;
  if (restored?.foundConnectorTools)
    host.foundConnectorTools = new Map(restored.foundConnectorTools);
  const history =
    restored?.messages ??
    toHistory(
      withoutSteeringMessages(request.history, initialSteering),
      request.prompt,
      request.sourceMessageId,
      offeredToolNames,
      deferredToolNames,
    );
  const representedHistoryIds = new Set(
    restored
      ? (restored.historyMessageIds ??
          history.flatMap((message) => {
            const id = (message as Message & { rakazoMessageId?: string }).rakazoMessageId;
            return id ? [id] : [];
          }))
      : [
          ...request.history.flatMap((message) => (message.id ? [message.id] : [])),
          ...(request.sourceMessageId ? [request.sourceMessageId] : []),
          ...initialSteering.map((item) => item.messageId),
        ],
  );
  // In a group the person's mid-run messages carry the same label as their history and
  // prompt; the raw text stays what ids and content are matched on.
  const steeringText = (item: AgentSteeringMessage) =>
    !request.promptSpeaker
      ? item.text
      : item.origin === "user"
        ? speakerText(request.promptSpeaker, item.text)
        : neutralizeSpeakerLabels(item.text);
  const promptWithSteering = (
    text: (item: AgentSteeringMessage) => string,
    prompt = request.prompt,
  ) => withInitialSteering(prompt, initialSteering.map(text));
  const initialPrompt = promptWithSteering((item) => item.text);
  const systemPrompt =
    restored?.systemPrompt ??
    (request.instructions ||
      fallbackSystemPrompt(toolDefs.some((tool) => tool.name === "computer_observe")));
  let piSession: PiSessionHandle | undefined;
  // Never write an unscoped transcript. Production requests carry userId;
  // callers without an authenticated context simply skip optional recording.
  if (sessionRecorder && context?.userId && !omitRunContent(request)) {
    try {
      const savedMessage = savedMessageFilter();
      const session = await sessionRecorder.start({
        runId: request.runId,
        threadId: request.threadId,
        botId: request.botId,
        userId: context.userId,
        traceId: context?.traceId,
        // A resumed computer-mode turn starts on the computer model.
        provider: host.activeModel.model.provider,
        model: host.activeModel.model.id,
        thinkingLevel: thinkingLevelFor(
          host.activeModel.model,
          host.activeModel.config.thinkingLevel,
        ),
        systemPrompt,
        initialMessages: history.map(savedMessage).map(withoutDirectoryInputs),
      });
      piSession = { appendMessage: (message) => session.appendMessage(savedMessage(message)) };
    } catch (error) {
      getLogger().warn("Pi session recording could not start", {
        runId: request.runId,
        error,
      });
    }
  }

  const toolCallIds = runToolCallIds(history as Message[], host.providerToolCallIds);
  let restoringCalls = false;
  if (request.canReplayDeviceDirectory || request.claimSteering)
    host.directoryResultIds = new Set();

  // The audience can change on steering or between two attempts at one model step.
  async function beforeRequest(ctx: TranscriptContext) {
    const ids = host.directoryResultIds;
    if (!ids?.size) return { context: ctx };
    const access = await request.canReplayDeviceDirectory?.();
    if (access) {
      const directory = host.directDirectory;
      const markOrigin =
        access !== true &&
        directory &&
        request.sourceMessageId &&
        !restored &&
        !seenSteeringIds.length
          ? projectMessageOrigin(directory, access.sourceDeviceId)
          : undefined;
      const project = (context: Context) => {
        const prepared = markOrigin?.(context) ?? context;
        const redacted = withoutDirectory(context, ids);
        return {
          context: prepared,
          redacted,
          async afterReservation() {
            const current = await request.canReplayDeviceDirectory?.();
            if (!current) return redacted;
            // A reservation can outlive the original login or the last user message.
            if (
              current === true ||
              access === true ||
              current.sourceDeviceId !== access.sourceDeviceId
            )
              return context;
            return prepared;
          },
        };
      };
      return { context: ctx, recheckOnRetry: true, project };
    }
    return { context: withoutDirectory(ctx, ids) };
  }

  async function claimSteering() {
    if (!request.claimSteering) return;
    const steering = await request.claimSteering([...seenSteeringIds]);
    if (steering.length === 0) return;
    seenSteeringIds.push(...steering.map((item) => item.id));
    for (const item of steering) {
      representedHistoryIds.add(item.messageId);
      turnMessageIds?.add(item.messageId);
    }
    if (steering.some((item) => item.images?.length && !item.imageFileFallback))
      hasCurrentImages = true;
    const messages = steering.map((item): Message => {
      const images = toPiImages(item.images);
      const text =
        item.origin === "user"
          ? midTaskMessagePrompt(
              steeringText(item),
              toolDefs.some((tool) => tool.name === "message_user"),
            )
          : midTaskMessageFromPrompt(steeringText(item), item.origin);
      return {
        role: "user",
        content: images.length ? [{ type: "text", text }, ...images] : text,
        timestamp: Date.now(),
      };
    });
    // Ordered with the turn's other events, so the run can treat it as a turn boundary.
    host.queue.push({
      type: "steered",
      fromRunUser: steering.some((item) => item.origin === "user"),
    });

    return messages;
  }

  let currentPrompt: string | undefined;
  async function start(agent: Agent, output: TurnOutput, getTools: () => AgentTool[]) {
    // No "working…" progress push here: the shell already renders its own
    // placeholder while a run is active, and emitting one here shows two.
    const images = toPiImages([
      ...(request.currentTurnImages ?? []),
      ...initialSteering.flatMap((item) => item.images ?? []),
    ]);
    if (!restored) {
      // Only the person's messages go under their label; anyone else's is framed by origin.
      const prompt = promptWithSteering(
        (item) =>
          item.origin === "user"
            ? steeringText(item)
            : midTaskMessageFromPrompt(steeringText(item), item.origin),
        request.promptSpeaker ? speakerText(request.promptSpeaker, request.prompt) : request.prompt,
      );
      if (initialSteering.length || images?.length) request.routineScript = undefined;
      const script = request.routineScript;
      const tool = script?.code && getTools().find((t) => t.name === "code_mode");
      if (!tool || !script?.code) {
        currentPrompt = prompt;
        await agent.prompt(prompt, images?.length ? images : undefined);
        return;
      }
      const args = { code: script.code, save: true };
      // Consume before dispatch. A model retry must never repeat a partially executed script.
      script.code = undefined;
      const id = `routine_${request.runId}`;
      toolCallIds.used.add(id);
      // Keep connector data in a tool result, separate from the owner's instructions.
      const timestamp = Date.now();
      const messages: Message[] = [
        { role: "user", content: prompt, timestamp },
        {
          role: "assistant",
          content: [{ type: "toolCall", id, name: tool.name, arguments: args }],
          ...HISTORY_ASSISTANT,
          usage: NO_USAGE,
          stopReason: "toolUse",
          timestamp,
        },
      ];
      host.scriptExecution = { id, start: messages, completed: [] };
      let result: AgentToolResult<unknown>;
      let failed = false;
      try {
        result = await tool.execute(id, args, signal);
      } catch {
        signal.throwIfAborted();
        failed = true;
        result = { content: [{ type: "text", text: savedScriptFailure }], details: undefined };
      } finally {
        host.scriptExecution = undefined;
      }
      if (host.pausePending) return;
      signal.throwIfAborted();
      if (result.terminate) {
        output.endAtToolResult(terminatingReplyText(result));
        return;
      }
      messages.push({
        role: "toolResult",
        toolCallId: id,
        toolName: tool.name,
        content: result.content,
        isError: failed || result.isError === true,
        timestamp: Date.now(),
      });
      for (const message of messages) {
        agent.state.messages.push(message);
        await piSession?.appendMessage(message);
      }
      output.recordReplayedCall();
      output.expectFinalReply();
      await agent.continue();
      return;
    }
    // Complete unresolved calls before another model choice. The executor
    // still enforces canonical approved arguments, routes and idempotency.
    // A terminating result ends the resumed turn like the live one.
    let replayTerminated = false;
    // Whether this resume answers a human pause (ask_user / takeover);
    // the choice-reminder tail below only applies to those interactions.
    let resumedAnsweredInteraction = false;
    const unresolved = new Set(unresolvedTurnCheckpointCalls(history as Message[]));
    if (restored.executionMode !== "sequential") {
      for (const message of [...history]) {
        if (message.role !== "assistant") continue;
        for (const call of message.content) {
          if (
            call.type !== "toolCall" ||
            !unresolved.has(call) ||
            call.id === restored.pendingToolCallId
          )
            continue;
          agent.state.messages.push({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [
              {
                type: "text",
                text: JSON.stringify(uncertainEffectResult(call.name, call.arguments)),
              },
            ],
            isError: true,
            timestamp: Date.now(),
          });
          unresolved.delete(call);
        }
      }
    }
    restoringCalls = true;
    const directoryOffered = toolDefs.some((tool) => tool.name === LIST_DEVICES && !tool.route);
    for (const message of [...history]) {
      if (message.role !== "assistant") continue;
      for (const call of message.content) {
        if (call.type !== "toolCall" || !unresolved.has(call)) continue;
        const tool = getTools().find((candidate) => candidate.name === call.name);
        if (!tool) throw new Error("Pending checkpoint tool is no longer available");
        const interaction = call.id === restored.pendingToolCallId && isAnsweredOnResumeCall(call);
        if (interaction) resumedAnsweredInteraction = true;
        let result: AgentToolResult<JsonValue | undefined>;
        let directoryResult = directoryScriptChild(call);
        try {
          signal.throwIfAborted();
          // Already answered: do not validate or run it again. A use_tool wrapper may
          // store its arguments as JSON text, which validation would reject.
          if (interaction) {
            result = {
              ...request.resumeToolResult,
              content: request.resumeToolResult?.content ?? [{ type: "text", text: initialPrompt }],
              details: undefined,
            };
          } else {
            const args = validateToolArguments(tool, {
              ...call,
              arguments: (tool.prepareArguments?.(call.arguments) ??
                call.arguments) as typeof call.arguments,
            });
            result = await tool.execute(call.id, args, signal);
          }
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ToolUnavailableError) directoryResult = false;
          result = {
            content: [
              {
                type: "text",
                text: sanitizeError(error instanceof Error ? error.message : String(error)),
              },
            ],
            details: {},
            isError: true,
          };
        }
        const omitResult = directoryResult && !directoryOffered;
        // A resumed child can echo its approved input even on failure.
        if (directoryResult && !omitResult) host.directoryResultIds?.add(call.id);
        agent.state.messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: omitResult ? [{ type: "text", text: TOOL_RESULT_UNAVAILABLE }] : result.content,
          details: omitResult ? undefined : result.details,
          isError: result.isError ?? false,
          timestamp: Date.now(),
        });
        unresolved.delete(call);
        output.recordReplayedCall();
        await piSession?.appendMessage(agent.state.messages.at(-1)!);
        if (host.pausePending || isTerminatingReplyResult(result)) {
          if (!host.pausePending) {
            // Replay must not run more calls or another model turn after the
            // result that already ended this turn; its reply is the final one.
            output.endAtToolResult(terminatingReplyText(result));
            replayTerminated = true;
          }
          break;
        }
      }
      if (host.pausePending || replayTerminated) break;
    }
    restoringCalls = false;
    for (const id of request.resumeToolResult?.historyMessageIds ?? []) {
      representedHistoryIds.add(id);
      turnMessageIds?.add(id);
    }

    if (host.pausePending || replayTerminated) return;
    // A repeated pause must checkpoint the approved input again. Only project it away once
    // execution has settled and before the model sees the restored calls.
    agent.state.messages = agent.state.messages.map(withoutDirectoryInputs);
    const addedHistory = withoutSteeringMessages(request.history, initialSteering).filter(
      (message) => message.id && !representedHistoryIds.has(message.id),
    );
    // Interleaved history belongs to other turns. Never claim it or save just the suffix
    // after it, even if the run checkpoints again.
    if (addedHistory.length) turnMessageIds = undefined;
    const replayed = toHistory(addedHistory, "", undefined, offeredToolNames, deferredToolNames);
    for (const id of runToolCallIds(replayed as Message[]).used) toolCallIds.used.add(id);
    // A checkpoint saved by a run that loaded no thread history (for
    // example a routine strategic-initiative check-in) owns only its
    // own pause turn, so the history loaded on resume predates that
    // turn. Appending it after the answered ask_user toolResult and
    // then popping trailing historical replies leaves an already
    // answered older user message as the final turn; the model then
    // re-answers that stale message instead of the card choice
    // (elie222/rakazo#8232). Put that pre-checkpoint history before
    // the restored pause turn. Checkpoints that already represented
    // the thread history keep the append path for intervening turns.
    const historyPredatesCheckpoint =
      (restored.historyMessageIds?.length ?? 0) === 0 && replayed.length > 0;
    if (historyPredatesCheckpoint) {
      agent.state.messages.unshift(...replayed);
    } else {
      agent.state.messages.push(...replayed);
    }
    for (const message of addedHistory) if (message.id) representedHistoryIds.add(message.id);
    for (const item of initialSteering) {
      // Messages this run took up mid-turn stay its steering until it ends, and the
      // saved turn may already hold them.
      if (representedHistoryIds.has(item.messageId)) continue;
      representedHistoryIds.add(item.messageId);
      const images = toPiImages(item.images);
      agent.state.messages.push({
        role: "user",
        content: images.length
          ? [{ type: "text", text: steeringText(item) }, ...images]
          : steeringText(item),
        timestamp: Date.now(),
      });
    }
    // A run cannot continue from an assistant message. What trails here is this
    // bot's own earlier reply, which the restored transcript already carries; a
    // continue from its tool results would extend that old reply. The unshift
    // branch above keeps the answered choice toolResult at the tail; the push
    // branch can still expose a historical user turn after this cleanup.
    for (let last = agent.state.messages.at(-1); isHistoryReply(last); ) {
      agent.state.messages.pop();
      last = agent.state.messages.at(-1);
    }
    // Alternative rakazo#8232 trigger: a regular card whose checkpoint already
    // represented the earlier history replays turns that arrived while the card
    // waited. After popping trailing historical replies, an intervening user
    // message can be left as the final turn, so the model answers that newer
    // message instead of the card choice. When the tail is not the answered
    // ask_user result, carry the same choice text as the final user turn.
    if (resumedAnsweredInteraction && !historyPredatesCheckpoint && replayed.length > 0) {
      const tail = agent.state.messages.at(-1);
      const endsOnAnsweredResult = isAnsweredOnResumeResult(tail, agent.state.messages);
      if (!endsOnAnsweredResult) {
        const choiceText = (request.resumeToolResult?.content ?? [])
          .map((part) => part.text)
          .join("\n")
          .trim();
        if (choiceText) {
          agent.state.messages.push({
            role: "user",
            content: choiceText,
            timestamp: Date.now(),
          });
        }
      }
    }
    output.expectFinalReply();
    await agent.continue();
  }
  return {
    start,
    beforeRequest: host.directoryResultIds ? beforeRequest : undefined,
    toolsByAgentName,
    claimSteering,
    get currentPrompt() {
      return currentPrompt;
    },
    get hasCurrentImages() {
      return hasCurrentImages;
    },
    get turnMessageIds() {
      return turnMessageIds;
    },
    history,
    representedHistoryIds,
    systemPrompt,
    piSession,
    toolCallIds,
    get restoringCalls() {
      return restoringCalls;
    },
  };
}
