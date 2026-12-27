import { createHash } from "node:crypto";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentRunRequest, AgentSteeringMessage } from "@rakazo/adapter-kit";
import { MoneyInputSchema } from "@rakazo/contracts";
import { blocksToAgentHistoryText, TOOL_STEP_CALLS_KEPT, toolStepOutcomeText } from "@rakazo/core";
import {
  bounded,
  IMAGE_NOT_KEPT,
  RESULT_NOT_KEPT,
  TOOL_CALL_SAVED_TEXT_MAX_CHARS,
} from "../../runs/turn/tool-step-calls.js";
import { USE_TOOL } from "../../tools/builtin.tool-definition.js";
import {
  CODE_MODE_ACTIVITY,
  earlierImagesNote,
  imageNotKeptNote,
  REPLAYED_SCREENSHOT_LEAD,
  resultNotKeptNote,
  systemNote,
  toolNotAvailableNote,
} from "../context/history-replay.prompt.js";
import { neutralizeSpeakerLabels } from "../context/history-speakers.js";
import type { TurnCache, TurnCacheMiss } from "../context/turn-cache.js";
import { turnCache, turnCacheMiss } from "../context/turn-cache.js";
import type { StoredTurn } from "./pi-runtime-transcript.js";
import { readTurnTranscript } from "./pi-runtime-transcript.js";
import { codeModeTool } from "./tools/code-mode/code-mode.tool-definition.js";
import { normalizeAgentToolName } from "./tools/pi-runtime-tool-names.js";
import { withoutNulls } from "./tools/pi-runtime-tool-parameters.js";
import { isBridgeTarget } from "./tools/pi-runtime-use-tool.js";

export function toPiImages(images: AgentRunRequest["currentTurnImages"]) {
  return (images ?? []).map((image) => ({
    type: "image" as const,
    data: Buffer.from(image.data).toString("base64"),
    mimeType: image.mimeType,
  }));
}

/**
 * Bump when the shape of replayed history changes (roles, labels, tool steps, images), so runs
 * record which replay format they used. Part of the prompt version.
 */
export const HISTORY_FORMAT_VERSION = 13;

/**
 * Provider, api and model stamped on replayed own replies. None matches a real model, so Pi
 * replays them as plain text from another model: no signatures or reasoning, same on every provider.
 */
export const HISTORY_ASSISTANT = {
  api: "rakazo-history",
  provider: "rakazo-history",
  model: "history",
};
export const NO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type HistoryMessage = Message & {
  rakazoHistory: true;
  rakazoMessageId?: string;
  rakazoCreatedAt?: string;
};

type HistoryEntry = AgentRunRequest["history"][number];
type HistoryStep = Extract<
  NonNullable<HistoryEntry["segments"]>[number],
  { steps: unknown }
>["steps"][number];
type HistoryCommon = Pick<
  HistoryMessage,
  "timestamp" | "rakazoHistory" | "rakazoMessageId" | "rakazoCreatedAt"
>;

/** The bot's words before a step, capped as the text form caps step notes. */
const REPLAYED_NOTE_MAX_CHARS = 300;

/** A provider-safe tool name, from the name the step stored. */
/** The name the tool is offered under, so a replayed call matches the tool the model has. */
function replayedToolName(tool: string): string {
  return normalizeAgentToolName(tool.trim());
}

/** The steps a replay shows: every step that starts within the calls a reply keeps. */
function replayedSteps(segments: NonNullable<HistoryEntry["segments"]>): HistoryStep[] {
  const steps: HistoryStep[] = [];
  let calls = 0;
  for (const segment of segments) {
    if (!("steps" in segment)) continue;
    for (const step of segment.steps) {
      if (calls >= TOOL_STEP_CALLS_KEPT) return steps;
      steps.push(step);
      calls += Math.max(1, Math.floor(Number(step.count)) || 1);
    }
  }
  return steps;
}

/**
 * Whether a reply replays as tool calls: every step it shows kept its tool name and its calls.
 * Older steps kept neither, and a reply with any of them stays in the text form, so a thread
 * never changes how an earlier reply reads.
 */
function replaysAsToolCalls(segments: NonNullable<HistoryEntry["segments"]>): boolean {
  const steps = replayedSteps(segments);
  return (
    steps.length > 0 &&
    steps.every(
      (step) =>
        typeof step.tool === "string" &&
        step.tool.length > 0 &&
        Array.isArray(step.calls) &&
        step.calls.length === step.count,
    )
  );
}

function replayedArguments(json: string | undefined): ToolCall["arguments"] {
  try {
    // Old calls can contain unpaired UTF-16 surrogates that a model API rejects in JSON.
    const value: unknown = JSON.parse(json ?? "{}", (key, item: unknown) => {
      // Leave differently named valid fields intact if repairing a key would collide with them.
      if (/\p{Surrogate}/u.test(key)) return undefined;
      return typeof item === "string" ? item.replace(/\p{Surrogate}/gu, "\uFFFD") : item;
    });
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as ToolCall["arguments"])
      : {};
  } catch {
    return {};
  }
}

/** The result a replayed call shows: what was kept of it, or how it ended when nothing was. */
/** How long a quote of the bot's own words after an image may be. */
const WORDS_AFTER_IMAGE_MAX_CHARS = 300;

function replayedResult(
  step: HistoryStep,
  call: NonNullable<HistoryStep["calls"]>[number],
  wordsAfter: string,
): { text: string; isError: boolean } {
  const outcome = toolStepOutcomeText(step);
  // A call in a step with mixed outcomes says itself whether it failed.
  const isError = call.failed === true || outcome === "failed" || outcome === "stopped";
  const ended = outcome ? `${outcome.charAt(0).toUpperCase()}${outcome.slice(1)}.` : "Done.";
  if (typeof call.result !== "string" || !call.result) return { text: ended, isError };
  if (call.result === RESULT_NOT_KEPT) return { text: resultNotKeptNote(ended), isError };
  // A saved result replays as saved; this only holds one saved any other way to the same size.
  if (!call.result.includes(IMAGE_NOT_KEPT))
    return { text: bounded(call.result, TOOL_CALL_SAVED_TEXT_MAX_CHARS), isError };
  // The image itself is gone; what the bot wrote right after seeing it is what it showed.
  const quote =
    wordsAfter.length > WORDS_AFTER_IMAGE_MAX_CHARS
      ? `${wordsAfter.slice(0, WORDS_AFTER_IMAGE_MAX_CHARS)}…`
      : wordsAfter;
  return { text: call.result.replace(IMAGE_NOT_KEPT, imageNotKeptNote(ended, quote)), isError };
}

/** The bot's next words after a step: the following step's note, or the text after the steps. */
function wordsAfterSteps(
  segments: NonNullable<HistoryEntry["segments"]>,
): Map<HistoryStep, string> {
  const after = new Map<HistoryStep, string>();
  let pending: HistoryStep[] = [];
  const settle = (words: string) => {
    for (const step of pending) after.set(step, words);
    pending = [];
  };
  for (const segment of segments) {
    if ("text" in segment) {
      if (segment.text.trim()) settle(segment.text.trim());
      continue;
    }
    for (const step of segment.steps) {
      const note = typeof step.note === "string" ? step.note.trim() : "";
      if (note) settle(note);
      pending.push(step);
    }
  }
  return after;
}

/**
 * An earlier reply that used tools, replayed as the turn it was: the bot's text and its calls,
 * with the arguments they were made with, as assistant messages, each call followed by the start
 * of what it returned. Ids and content are a pure function of the stored message, so replay
 * stays stable for prompt caching.
 */
function replayedToolReply(
  m: HistoryEntry,
  segments: NonNullable<HistoryEntry["segments"]>,
  common: HistoryCommon,
  offered: ReadonlySet<string>,
  deferred: ReadonlySet<string>,
): HistoryMessage[] {
  const idPrefix = `h${createHash("sha256")
    .update(m.id ?? `${m.createdAt ?? ""}:${m.content}`)
    .digest("hex")
    .slice(0, 16)}`;
  const shown = new Set(replayedSteps(segments));
  const wordsAfter = wordsAfterSteps(segments);
  // The run hydrates at most the most recent kept screenshot; it goes back on the call that took it.
  const screenshot = toPiImages(m.images)[0];
  const lastImageCall = [...segments]
    .flatMap((segment) => ("steps" in segment ? segment.steps : []))
    .flatMap((step) => step.calls ?? [])
    .findLast((call) => call.image);
  const messages: HistoryMessage[] = [];
  const assistant = (
    content: AssistantMessage["content"],
    stopReason: AssistantMessage["stopReason"],
  ) =>
    messages.push({
      role: "assistant",
      content,
      ...HISTORY_ASSISTANT,
      usage: NO_USAGE,
      stopReason,
      ...common,
    });
  let text = "";
  let notedScript = false;
  let calls = 0;
  for (const segment of segments) {
    if ("text" in segment) {
      if (segment.text.trim()) text = text ? `${text}\n\n${segment.text}` : segment.text;
      continue;
    }
    for (const step of segment.steps) {
      if (!shown.has(step)) continue;
      const note = typeof step.note === "string" ? step.note.trim() : "";
      const direct = (step.calls ?? []).filter((call) => !call.viaCodeMode);
      if (direct.length < step.count && !notedScript) {
        text = [text, CODE_MODE_ACTIVITY].filter(Boolean).join("\n");
        notedScript = true;
      }
      const said = [
        text,
        note.length > REPLAYED_NOTE_MAX_CHARS ? `${note.slice(0, REPLAYED_NOTE_MAX_CHARS)}…` : note,
      ]
        .filter(Boolean)
        .join("\n\n");
      if (!direct.length) {
        text = said;
        continue;
      }
      text = "";
      const name = replayedToolName(step.tool!);
      // A tool reached through use_tool replays as the use_tool call the model makes for it.
      const viaUseTool = deferred.has(name);
      const kept = direct.slice(0, TOOL_STEP_CALLS_KEPT - calls);
      const toolCalls: ToolCall[] = kept.map((call) => {
        const args = replayedArguments(call.arguments);
        return {
          type: "toolCall",
          id: `${idPrefix}_${calls++}`,
          name: viaUseTool ? USE_TOOL : name,
          arguments: viaUseTool ? { name, arguments: args } : args,
        };
      });
      assistant(
        [...(said ? [{ type: "text" as const, text: said }] : []), ...toolCalls],
        "toolUse",
      );
      for (const [index, call] of toolCalls.entries()) {
        const stored = kept[index]!;
        const result = replayedResult(step, stored, wordsAfter.get(step) ?? "");
        const seen = screenshot && stored === lastImageCall;
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [
            {
              type: "text",
              text: `${
                seen
                  ? (stored.result ?? "").replace(IMAGE_NOT_KEPT, REPLAYED_SCREENSHOT_LEAD)
                  : result.text
              }${offered.has(name) || viaUseTool ? "" : toolNotAvailableNote(name)}`,
            },
            ...(seen ? [screenshot] : []),
          ],
          isError: result.isError,
          ...common,
        });
      }
    }
  }
  if (text) assistant([{ type: "text", text }], "stop");
  return messages;
}

// A UI-only system notice has no model message and cannot interrupt a saved turn.
export function isEmptySystemNotice(message: HistoryEntry) {
  return message.role === "system" && !message.content.trim();
}

export function isTurnInterim(message: HistoryEntry, runId: string) {
  return message.turn?.runId === runId && message.turn.kind !== "reply";
}

/** Match every represented ID exactly once without crossing an unrelated message. */
function matchTurn(
  prior: AgentRunRequest["history"],
  index: number,
  represents: string[],
  covered: Set<number>,
) {
  const remaining = new Set(represents);
  if (remaining.size !== represents.length) return;
  const owner = prior[index]!.turn;
  const interim: HistoryEntry[] = [];
  let first = index;
  while (remaining.size) {
    const message = prior[--first];
    if (!message?.id || covered.has(first)) return;
    if (remaining.delete(message.id)) continue;
    if (owner?.kind !== "reply" || !isTurnInterim(message, owner.runId)) return;
    if (message.content.trim()) interim.push(message);
  }
  return { first, interim: interim.reverse() };
}

/** The money cards a turn's own calls hold, written as history writes a posted card. */
function calledMoneyCards(messages: Message[]): string[] {
  return messages.flatMap((message) =>
    message.role !== "assistant"
      ? []
      : message.content.flatMap((part) => {
          if (part.type !== "toolCall") return [];
          const call = part.name === USE_TOOL ? part.arguments : part;
          if (call.name !== "show_money") return [];
          const card = MoneyInputSchema.safeParse(withoutNulls(call.arguments));
          return card.success ? [blocksToAgentHistoryText([{ kind: "money", ...card.data }])] : [];
        }),
  );
}

/** Keep published updates after the cached input. Only progress can repeat narration. */
function withUpdates(messages: Message[], interim: HistoryEntry[]) {
  if (!interim.length) return messages;
  const reply = messages.at(-1)!;
  if (reply.role !== "assistant") return messages;
  const spoken: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) if (part.type === "text") spoken.push(part.text.trim());
  }
  // A published progress row can join several consecutive working notes.
  const narrated = (text: string) =>
    spoken.some((part, index) => {
      let end = part.length;
      if (!text.startsWith(part)) return false;
      while (end < text.length) {
        const next = spoken[++index];
        if (next === undefined || !text.startsWith(`\n\n${next}`, end)) return false;
        end += 2 + next.length;
      }
      return true;
    });
  const systemUpdates: string[] = [];
  const replyUpdates: string[] = [];
  for (const update of interim) {
    if (update.role === "system") systemUpdates.push(update.content);
    else if (update.turn?.kind !== "progress" || !narrated(update.content.trim()))
      replyUpdates.push(update.content);
  }
  const before = messages.slice(0, -1);
  if (systemUpdates.length) {
    before.push({
      role: "user",
      content: systemNote(systemUpdates.join("\n")),
      timestamp: reply.timestamp,
    });
  }
  if (!replyUpdates.length) return [...before, reply];
  const content = [...reply.content];
  const text = content.findIndex((part) => part.type === "text");
  const notes = replyUpdates.map((update) => ({ type: "text" as const, text: `${update}\n\n` }));
  content.splice(text < 0 ? content.length : text, 0, ...notes);
  return [...before, { ...reply, content }];
}

/**
 * A queued prompt can arrive before the previous reply but be sent to the model
 * after it. Restore that order before matching either turn. Work backwards so
 * a later queued prompt moves out of the way of an earlier one.
 */
function replayOrder(history: HistoryEntry[]) {
  const prior = [...history];
  const records = new Map<HistoryEntry, StoredTurn | undefined>();
  const prefixes = new Map<string, TurnCache>();
  const links = new Map<HistoryEntry, { id: string; afterReply: string }>();
  for (const entry of prior) {
    if (entry.role !== "assistant" || entry.speaker || !entry.transcript) continue;
    const record = readTurnTranscript(entry.transcript);
    if (record && "promptId" in record) {
      prefixes.set(record.promptId, record.cache);
      if (record.afterReply)
        links.set(entry, { id: record.promptId, afterReply: record.afterReply });
    } else {
      records.set(entry, record);
      const prompt = record?.prompt;
      if (prompt?.afterReply && record?.represents[0] === prompt.id)
        links.set(entry, { id: prompt.id, afterReply: prompt.afterReply });
    }
  }
  const positions = new Map(prior.map((m, i) => [m.id, i]));
  for (let index = prior.length - 1; index >= 0; index--) {
    const prompt = links.get(prior[index]!);
    if (!prompt) continue;
    const source = positions.get(prompt.id);
    const after = positions.get(prompt.afterReply);
    if (source === undefined || after === undefined || source >= after || after >= index) continue;
    const message = prior[source]!;
    // Shared spaces label even the sender's own prompt. Its stored ID identifies
    // the input. A speaker label only disqualifies a reply from another bot.
    if (message.role !== "user") continue;
    // Only cross saved replies and their own updates or explicitly linked prompts.
    let boundary = after;
    while (boundary > source) {
      const crossed = links.get(prior[boundary]!);
      if (!crossed && !records.get(prior[boundary]!)) break;
      const owner = prior[boundary]!.turn;
      boundary--;
      if (owner?.kind === "reply") {
        while (boundary > source && isTurnInterim(prior[boundary]!, owner.runId)) boundary--;
      }
      // Another request can arrive later but run first. Its transcript must
      // place that exact prompt immediately after the preceding saved reply.
      if (
        boundary > source + 1 &&
        crossed &&
        prior[boundary]!.role === "user" &&
        prior[boundary]!.id === crossed.id &&
        prior[boundary - 1]!.id === crossed.afterReply
      )
        boundary--;
    }
    if (boundary !== source) continue;
    prior.splice(source, 1);
    prior.splice(after, 0, message);
    for (let i = source; i <= after; i++) positions.set(prior[i]!.id, i);
  }
  return { prior, records, positions, prefixes };
}

/**
 * Earlier turns stored as they were sent, by the index of the reply that ended each, with the
 * indexes of the messages it stands for. Only replay tools still offered under the same name.
 * Keep the prompt at its original position when other messages separate it from the reply.
 */
function storedTurns(
  history: AgentRunRequest["history"],
  offered: ReadonlySet<string>,
  deferred: ReadonlySet<string>,
) {
  const { prior, records, positions, prefixes } = replayOrder(history);
  const turns = new Map<number, StoredTurn & { interim?: HistoryEntry[] }>();
  const covered = new Set<number>();
  const misses = new Map<number, TurnCacheMiss>();
  for (const [index, entry] of prior.entries()) {
    if (!records.has(entry)) continue;
    const turn = records.get(entry);
    if (!turn) {
      misses.set(index, "unreadable");
      continue;
    }
    // A tool the run no longer offers as it was called replays with a note, from the reply.
    const calls = turn.messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((part) => (part.type === "toolCall" ? [part] : []))
        : [],
    );
    const unavailable = calls.some((call) => {
      if (!offered.has(call.name)) return true;
      if (call.name !== USE_TOOL) return false;
      // The bridge can also run a directly listed tool. A catalog hit from a previous run
      // alone is not proof that the tool is still available.
      const name = call.arguments.name;
      return (
        typeof name !== "string" ||
        !isBridgeTarget(name) ||
        name === codeModeTool.name ||
        (!deferred.has(name) && !offered.has(name))
      );
    });
    if (unavailable) {
      misses.set(index, "tool-unavailable");
      continue;
    }
    const match = matchTurn(prior, index, turn.represents, covered);
    if (!match) {
      // A progress update or system note can land between the prompt and reply.
      // Only split a plain reply. Moving tool results past an intervening message
      // would rewrite the cached prefix and could replay much more than the reply.
      const prompt = turn.prompt;
      const source = prompt && positions.get(prompt.id);
      if (
        !prompt ||
        source === undefined ||
        source >= index ||
        covered.has(source) ||
        prior[source]?.role !== "user" ||
        turn.represents.length !== 1 ||
        turn.represents[0] !== prompt.id ||
        turn.messages[prompt.at]?.role !== "user" ||
        !turn.messages.slice(0, prompt.at).every((message) => message.role === "user") ||
        prompt.at !== turn.messages.length - 2 ||
        calls.length > 0
      ) {
        misses.set(index, "history-gap");
        continue;
      }
      turns.set(source, {
        ...turn,
        cache: undefined,
        messages: turn.messages.slice(0, prompt.at + 1),
      });
      turns.set(index, {
        ...turn,
        prompt: undefined,
        messages: turn.messages.slice(prompt.at + 1),
      });
      covered.add(source);
      covered.add(index);
      if (!turn.cache) misses.set(index, "not-stored");
      continue;
    }
    if (!turn.cache) misses.set(index, "not-stored");
    for (let at = match.first; at <= index; at += 1) covered.add(at);
    turns.set(index, { ...turn, interim: match.interim });
  }
  return { prior, turns, covered, misses, prefixes };
}

/** What the model reads for a message by someone other than this bot or the human of a direct chat. */
export function speakerText(speaker: string, text: string): string {
  return `[${speaker}]: ${neutralizeSpeakerLabels(text)}`;
}

/**
 * Replays stored messages with their real roles. This bot's own replies are assistant turns,
 * with any tool steps as tool calls and results when `toolCalls` is set;
 * a message with a `speaker` (another bot, or the human in a group) is a user turn that starts
 * with "[speaker]: ". A system line (a stop or expiry note) is a user turn that starts with
 * "System note: ". These labels exist only here: they are never stored or shown in the app.
 * Content is a pure function of the message, so replayed history is stable for prompt caching.
 */
export function toHistory(
  history: AgentRunRequest["history"],
  prompt: string,
  sourceMessageId?: string | null,
  /**
   * The tools this run offers, by the name the model calls them. Earlier tool steps replay as
   * tool calls only when there are some: some providers reject calls in a request without tools.
   */
  offered: ReadonlySet<string> = new Set(),
  /** The tools this run reaches through use_tool instead of listing them. */
  deferred: ReadonlySet<string> = new Set(),
  /** Optional visible-history prefix hint (version 2) carried on the thread for non-tool-replaying runs. */
  visibleTurnCache?: string,
  /**
   * When true (non-tool-replaying runs), keep a queued prompt in its original chronological
   * position if later messages already follow it in history, so draining a queued burst stays
   * append-only for prompt caching instead of mutating the middle of the prefix on every turn.
   */
  keepNonTrailingPrompt = false,
): HistoryMessage[] {
  let duplicatePromptIndex = -1;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (
      message?.role === "user" &&
      (sourceMessageId ? message.id === sourceMessageId : message.content === prompt)
    ) {
      duplicatePromptIndex = index;
      break;
    }
  }
  const parsedVisibleHint = visibleTurnCache ? readTurnTranscript(visibleTurnCache) : undefined;
  const visiblePrefix =
    parsedVisibleHint && "version" in parsedVisibleHint && parsedVisibleHint.version === 2
      ? parsedVisibleHint
      : undefined;
  const hasLaterHistory =
    duplicatePromptIndex >= 0 &&
    history.slice(duplicatePromptIndex + 1).some((message) => !isEmptySystemNotice(message));
  const carriesVisibleHint =
    duplicatePromptIndex >= 0 &&
    Boolean(visiblePrefix && history[duplicatePromptIndex]?.id === visiblePrefix.promptId);
  const skipDuplicateIndex =
    keepNonTrailingPrompt && (hasLaterHistory || carriesVisibleHint) ? -1 : duplicatePromptIndex;
  const prior = history.filter(
    (message, index) => index !== skipDuplicateIndex && !isEmptySystemNotice(message),
  );
  const stored = storedTurns(prior, offered, deferred);
  if (visiblePrefix && !stored.prefixes.has(visiblePrefix.promptId)) {
    stored.prefixes.set(visiblePrefix.promptId, visiblePrefix.cache);
  }
  const replayed = stored.prior.map((m, index): HistoryMessage[] => {
    const created = m.createdAt ? Date.parse(m.createdAt) : Number.NaN;
    const miss = stored.misses.get(index);
    const common = {
      ...(miss ? { [turnCacheMiss]: miss } : {}),
      timestamp: Number.isNaN(created) ? 0 : created,
      rakazoHistory: true as const,
      rakazoMessageId: m.id,
      rakazoCreatedAt: m.createdAt,
    };
    const turn = stored.turns.get(index);
    if (turn) {
      // The prompt keeps its message's id, so history lookups still list what the person said;
      // the rest of the turn belongs to the reply. Recorded usage measured that turn's whole
      // request, not this one, and Pi sizes the output budget from the last usage it finds.
      const { prompt } = turn;
      // The cache ends before any added notice, at the original reply's index.
      return withUpdates(turn.messages, turn.interim ?? []).map(
        (message, at) =>
          ({
            ...message,
            ...(message.role === "assistant" ? { usage: NO_USAGE } : {}),
            ...common,
            ...(turn.cache && at === turn.messages.length - 1 ? { [turnCache]: turn.cache } : {}),
            ...(prompt && at === prompt.at ? { rakazoMessageId: prompt.id } : {}),
          }) as HistoryMessage,
      );
    }
    if (stored.covered.has(index)) return [];
    if (m.role === "assistant" && !m.speaker) {
      if (offered.size > 0 && m.segments && replaysAsToolCalls(m.segments))
        return replayedToolReply(m, m.segments, common, offered, deferred);
      // A reply whose blocks render to nothing has no text to replay.
      if (!m.content.trim()) return [];
      const prefix = m.id ? stored.prefixes.get(m.id) : undefined;
      return [
        {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: m.content }],
          ...HISTORY_ASSISTANT,
          usage: NO_USAGE,
          stopReason: "stop" as const,
          ...(prefix && { [turnCache]: prefix }),
          ...common,
        },
      ];
    }
    const text =
      m.role === "system"
        ? systemNote(m.content)
        : m.speaker
          ? speakerText(m.speaker, m.content)
          : m.content;
    // Pictures ride on the human's turn only, never on a bot's.
    const prefix = m.id ? stored.prefixes.get(m.id) : undefined;
    const images = m.role === "assistant" ? [] : toPiImages(m.images);
    return [
      {
        role: "user" as const,
        ...(prefix && { [turnCache]: prefix }),
        content: images.length
          ? [
              ...(text.trim() ? [{ type: "text" as const, text }] : []),
              {
                type: "text" as const,
                text: earlierImagesNote(
                  images.length,
                  Number.isNaN(created) ? undefined : new Date(created),
                ),
              },
              ...images,
            ]
          : text,
        ...common,
      },
    ];
  });
  // In front of the bot's own reply, a card's text is something it copies into later replies. It
  // is left out only where a call in the same turn holds the identical card.
  let turn = 0;
  const turns = stored.prior.map((m, index) =>
    m.role === "user" && !stored.covered.has(index) ? ++turn : turn,
  );
  const called = new Set(
    replayed.flatMap((messages, index) =>
      calledMoneyCards(messages).map((card) => `${turns[index]} ${card}`),
    ),
  );
  if (!called.size) return replayed.flat();
  return replayed.flatMap((messages, index) =>
    messages.flatMap((message): HistoryMessage[] => {
      if (message.role !== "assistant") return [message];
      const content = message.content.filter(
        (part) => part.type !== "text" || !called.has(`${turns[index]} ${part.text.trim()}`),
      );
      return content.length ? [{ ...message, content }] : [];
    }),
  );
}

/** Part of this bot's own replayed reply: its text, its tool calls or their results. */
export function isHistoryReply(message: Message | undefined): boolean {
  return (
    (message?.role === "assistant" || message?.role === "toolResult") &&
    Boolean((message as Message & { rakazoHistory?: true }).rakazoHistory)
  );
}

export function withoutSteeringMessages(
  history: AgentRunRequest["history"],
  steering: AgentSteeringMessage[],
): AgentRunRequest["history"] {
  if (steering.length === 0) return history;
  const result = [...history];
  let beforeIndex = result.length - 1;
  for (let steeringIndex = steering.length - 1; steeringIndex >= 0; steeringIndex -= 1) {
    const steeringMessage = steering[steeringIndex];
    for (let index = beforeIndex; index >= 0; index -= 1) {
      const message = result[index];
      if (
        message?.role !== "user" ||
        (message.id
          ? message.id !== steeringMessage?.messageId
          : message.content !== (steeringMessage?.historyText ?? steeringMessage?.text))
      ) {
        continue;
      }
      result.splice(index, 1);
      beforeIndex = index - 1;
      break;
    }
  }
  return result;
}
