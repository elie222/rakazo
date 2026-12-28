import type { Agent, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue, Message } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentSteeringMessage } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import {
  isTerminatingReplyResult,
  terminatingReplyText,
  uncertainEffectResult,
} from "../../approvals/approval-effect.js";
import { isRunningShellCommand } from "../../computers/sandbox/shell-command-stream.js";
import {
  midTaskMessageFromPrompt,
  midTaskMessagePrompt,
} from "../../runs/assembly/run-replies.prompt.js";
import {
  isAnsweredOnResumeCall,
  isAnsweredOnResumeResult,
} from "../../runs/turn/answered-on-resume.js";
import { runToolCallIds } from "../../runs/turn/tool-call-ids.js";
import { toolCompletionOutcome } from "../../runs/turn/tool-completion-audit.js";
import { toolResultRequiresFreshRead } from "../../runs/turn/tool-step-calls.js";
import {
  restoreTurnCheckpoint,
  unresolvedTurnCheckpointCalls,
  withoutSavedToolEvidence,
} from "../../runs/turn/turn-checkpoint.js";
import { deferredToolsNameIndex } from "../../tools/builtin-tool-bridge.js";
import { neutralizeSpeakerLabels } from "../context/history-speakers.js";
import {
  deferredToolsSection,
  fallbackSystemPrompt,
  resumedRequestNote,
  withInitialSteering,
} from "../runtime.prompt.js";
import { sanitizeError } from "./pi-runtime-errors.js";
import {
  HISTORY_ASSISTANT,
  isEmptySystemNotice,
  isHistoryReply,
  isTurnInterim,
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
import { omitRunContent } from "./usage/pi-telemetry.js";

export async function preparePiTurn(
  host: ToolHost,
  allTools: AgentTool[],
  sessionRecorder?: PiSessionRecorder,
  toolsByAgentName = agentToolDefinitions(host.request.tools, host.request.botId),
  initialSteeringPromise?: Promise<AgentSteeringMessage[]>,
) {
  const { request, signal, context } = host;
  const toolDefs = request.tools;

  // Replayed calls to tools the model no longer has say so in their results.
  const offeredToolNames = new Set(allTools.map((tool) => tool.name));
  // Tools the run can call but does not list are reached through use_tool, and replay so.
  const deferredToolNames = new Set(
    [...toolsByAgentName.keys()].filter((name) => !offeredToolNames.has(name)),
  );
  const seenSteeringIds: string[] = [];
  let initialSteering: AgentSteeringMessage[];
  if (initialSteeringPromise) {
    initialSteering = await initialSteeringPromise;
  } else {
    request.onResponseStage?.("steering_start");
    initialSteering = request.claimSteering ? await request.claimSteering([]) : [];
    request.onResponseStage?.("steering_done");
  }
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
      request.visibleTurnCache,
      Boolean(request.onVisibleTurnCache || request.visibleTurnCache),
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
  const deferredIndex =
    !restored && deferredToolNames.size > 0
      ? deferredToolsNameIndex(
          [...toolsByAgentName.values()].filter((tool) => deferredToolNames.has(tool.name)),
        )
      : "";
  const basePrompt =
    restored?.systemPrompt ??
    (request.instructions ||
      fallbackSystemPrompt(toolDefs.some((tool) => tool.name === "computer_observe")));
  const systemPrompt = restored
    ? basePrompt
    : [basePrompt, deferredToolsSection(deferredIndex)].filter(Boolean).join("\n\n");
  let piSession: PiSessionHandle | undefined;
  // Never write an unscoped transcript. Production requests carry userId;
  // callers without an authenticated context simply skip optional recording.
  if (sessionRecorder && context?.userId && !omitRunContent(request)) {
    try {
      piSession = await sessionRecorder.start({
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
        initialMessages: history.map(withoutSavedToolEvidence),
      });
    } catch (error) {
      getLogger().warn("Pi session recording could not start", {
        runId: request.runId,
        error,
      });
    }
  }

  const toolCallIds = runToolCallIds(history as Message[], host.providerToolCallIds);
  let restoringCalls = false;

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
      if (request.routineScript) {
        const interrupted = Boolean(initialSteering.length || images?.length);
        getLogger().info("routine.script_offer", {
          available: offeredToolNames.has("code_mode"),
          interrupted,
          cached: Boolean(request.routineScript.code),
        });
        if (interrupted) request.routineScript = undefined;
      }
      const script = request.routineScript;
      const tool = script?.code && getTools().find((t) => t.name === "code_mode");
      if (!tool || !script?.code) {
        currentPrompt = prompt;
        await agent.prompt(prompt, images?.length ? images : undefined);
        return;
      }
      const args = { code: script.code, save: true };
      const savedConnectors = script.connectorTools;
      // Consume before dispatch. A model retry must never repeat a partially executed script.
      script.code = undefined;
      script.connectorTools = undefined;
      if (savedConnectors) {
        host.foundConnectorTools ??= new Map();
        for (const [name, connectorId] of Object.entries(savedConnectors)) {
          host.foundConnectorTools.set(name, connectorId);
        }
      }
      const id = `routine_${request.runId}`;
      toolCallIds.used.add(id);
      // Keep connector data in a tool result, separate from the owner's instructions.
      const timestamp = Date.now();
      const messages: Message[] = [
        { role: "user", content: prompt, timestamp },
        {
          role: "assistant",
          content: [{ type: "toolCall", id, name: tool.name, arguments: { saved: true } }],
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
        await piSession?.appendMessage(withoutSavedToolEvidence(message));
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
    for (const message of [...history]) {
      if (message.role !== "assistant") continue;
      for (const call of message.content) {
        if (call.type !== "toolCall" || !unresolved.has(call)) continue;
        const tool = getTools().find((candidate) => candidate.name === call.name);
        if (!tool) throw new Error("Pending checkpoint tool is no longer available");
        const interaction = call.id === restored.pendingToolCallId && isAnsweredOnResumeCall(call);
        if (interaction) resumedAnsweredInteraction = true;
        let result: AgentToolResult<JsonValue | undefined>;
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
        agent.state.messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
          details: result.details,
          isError: result.isError ?? false,
          timestamp: Date.now(),
        });
        unresolved.delete(call);
        output.recordReplayedCall();
        await piSession?.appendMessage(withoutSavedToolEvidence(agent.state.messages.at(-1)!));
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
    const addedHistory = withoutSteeringMessages(request.history, initialSteering).filter(
      (message) =>
        message.id && !representedHistoryIds.has(message.id) && !isEmptySystemNotice(message),
    );
    // Interleaved history belongs to other turns. Never claim it or save just the suffix
    // after it, even if the run checkpoints again.
    const interleaved = addedHistory.some((message) => !isTurnInterim(message, request.runId));
    if (interleaved && turnMessageIds) {
      getLogger().info("model.turn_transcript_skipped", { reason: "interleaved" });
      turnMessageIds = undefined;
    }
    // Our own updates travel with the final reply. Inserting them before steering
    // would mark the preceding tool calls as history and cut them out of the saved turn.
    const replayed = interleaved
      ? toHistory(addedHistory, "", undefined, offeredToolNames, deferredToolNames)
      : [];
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
      // Other turns answered these while this one waited; without a pointer back, the model
      // answers the newest of them. An answered card carries its own below.
      if (replayed.length > 0 && !resumedAnsweredInteraction) {
        const source = request.history.find((message) => message.id === request.sourceMessageId);
        agent.state.messages.push({
          role: "user",
          content: resumedRequestNote(source?.content),
          timestamp: Date.now(),
        });
      }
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

export function appendLiveMemory(
  host: ToolHost,
  results: Extract<Message, { role: "toolResult" }>[],
) {
  const live = host.request.liveMemory;
  if (live) {
    live.afterTools(
      results.flatMap((result) => {
        const name = host.liveToolNames?.get(result.toolCallId);
        if (
          !name ||
          isRunningShellCommand(result.details) ||
          toolResultRequiresFreshRead(name, result)
        )
          return [];
        return [
          {
            id: result.toolCallId,
            name,
            failed: result.isError || toolCompletionOutcome({ result }) === "failed",
            text: () =>
              result.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n"),
          },
        ];
      }),
    );
    host.liveToolNames?.clear();
    // Append only to the new result, before it becomes part of signed history.
    const last = results.at(-1);
    const note = live.take();
    if (last && note) last.content = [...last.content, { type: "text", text: note }];
  }
}
