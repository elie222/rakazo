import type { Message } from "@earendil-works/pi-ai";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { withoutSavedToolEvidence } from "../../runs/turn/turn-checkpoint.js";
import { USE_TOOL } from "../../tools/builtin.tool-definition.js";
import { RECALLED_MEMORY_LEAD } from "../context/runtime-context.prompt.js";
import type { TurnCache } from "../context/turn-cache.js";
import { containsImage, lastHistoryIndex, TurnCacheSchema } from "../context/turn-cache.js";

/**
 * A finished turn as its last request sent it, and the reply, stored with that reply. The bot's
 * next turn replays these messages instead of rebuilding them from the stored reply, so its
 * request starts with the earlier request byte for byte and the provider reuses it from cache.
 */
interface TurnTranscript {
  version: 1;
  cache?: TurnCache;
  /** The history messages the turn stands for: its prompt and steering it took up. */
  represents: string[];
  messages: Message[];
  /** Which message is the person's prompt, and the history message it was sent for. */
  prompt?: { at: number; id: string; afterReply?: string };
}

/** Larger turns are replayed from the stored reply instead; history is read on every run. */
const MAX_TRANSCRIPT_CHARS = 256_000;

type Part = Exclude<Message["content"], string>[number];

type Tagged = Message & { rakazoHistory?: true; rakazoMessageId?: string };

function isRecall(message: Tagged): boolean {
  const content = message.content;
  const text =
    typeof content === "string"
      ? content
      : (content.find((part) => part.type === "text")?.text ?? "");
  return (
    message.role === "user" &&
    Boolean(message.rakazoHistory) &&
    !message.rakazoMessageId &&
    text.startsWith(`${RECALLED_MEMORY_LEAD} `)
  );
}

/** What the provider sees of a message: no Rakazo tags, and no tool details it is never sent. */
function sentForm(message: Message): Message {
  const {
    rakazoHistory,
    rakazoMessageId,
    rakazoCreatedAt,
    rakazoRemovedThinking,
    rakazoShortened,
    ...rest
  } = message as Tagged & {
    rakazoCreatedAt?: string;
    rakazoRemovedThinking?: boolean;
    rakazoShortened?: boolean;
  };
  void rakazoHistory;
  void rakazoMessageId;
  void rakazoCreatedAt;
  void rakazoRemovedThinking;
  void rakazoShortened;
  const kept = withoutSavedToolEvidence(rest as Message);
  if (kept.role !== "toolResult") return kept;
  const { details, ...result } = kept as Message & { details?: unknown };
  void details;
  return result as Message;
}

/**
 * The turn from its first message after the stored history (recalled memory, then the prompt) to
 * a plain reply. For image turns keep only a hint for the preceding history, so media
 * always comes from the currently authorized sources.
 */
export function captureTurnTranscript(
  sent: readonly Message[] | undefined,
  reply: Message | undefined,
  represents: readonly string[],
  promptId?: string,
  cache?: TurnCache,
): string | undefined {
  function skipped(reason: string) {
    getLogger().info("model.turn_transcript_skipped", { reason });
    return undefined;
  }
  if (!sent || reply?.role !== "assistant" || reply.stopReason !== "stop")
    return skipped("incomplete");
  if (reply.content.some((part) => part.type === "toolCall")) return skipped("pending-tool");
  if (!reply.content.some((part) => part.type === "text" && part.text.trim()))
    return skipped("empty");
  const tagged = sent as readonly Tagged[];
  const lastHistory = lastHistoryIndex(tagged);
  // The instructions lead every request on their own; the turn starts after them.
  let start = tagged.findIndex(
    (message, index) =>
      index > lastHistory && !message.rakazoHistory && (message.role as string) !== "system",
  );
  if (start < 0 || tagged[start]?.role !== "user") return skipped("prompt-boundary");
  const promptAt = start;
  const previous = tagged[lastHistory];
  const afterReply = previous?.role === "assistant" ? previous.rakazoMessageId : undefined;
  if (start > 0 && isRecall(tagged[start - 1]!)) start -= 1;
  // A tool found mid-turn is announced in a system message. The next run declares its own tools,
  // so that notice is not part of what a later turn replays.
  const messages = [
    ...sent.slice(start).filter((message) => (message.role as string) !== "system"),
    reply,
  ].map(sentForm);
  // Store only the preceding verified history boundary, never omitted tool or media data.
  function prefix(reason: string) {
    getLogger().info("model.turn_transcript_skipped", { reason });
    if (!promptId || lastHistory < 0 || !cache) return;
    const latest = cache.diagnostics?.latest;
    const count = lastHistory + 1;
    const digest =
      cache.count === count
        ? cache.digest
        : latest && cache.count - latest.count === count
          ? latest.prefix
          : undefined;
    if (!digest) return;
    const record = JSON.stringify({
      version: 2,
      promptId,
      afterReply,
      cache:
        cache.count === count
          ? cache
          : {
              startedAt: cache.startedAt,
              count,
              digest,
              shortened: cache.shortened.filter((i) => i < count),
              stripped: cache.stripped?.filter((i) => i < count),
            },
    });
    if (record.length <= MAX_TRANSCRIPT_CHARS) return record;
  }
  // Full turn replay would bypass the compact activity marker and re-send source.
  if (
    messages.some(
      (m) =>
        m.role === "assistant" &&
        m.content.some(
          (p) =>
            p.type === "toolCall" &&
            (p.name === "code_mode" ||
              p.arguments?.scriptIndex !== undefined ||
              (p.name === USE_TOOL && p.arguments?.name === "read_history")),
        ),
    )
  )
    return prefix("compact-activity");
  if (messages.some(containsImage)) return prefix("image");
  const transcript: TurnTranscript = {
    version: 1,
    cache,
    represents: [...represents],
    messages,
    ...(promptId ? { prompt: { at: promptAt - start, id: promptId, afterReply } } : {}),
  };
  let serialized = JSON.stringify(transcript);
  if (cache?.diagnostics && serialized.length > MAX_TRANSCRIPT_CHARS)
    serialized = JSON.stringify({
      ...transcript,
      cache: {
        ...cache,
        diagnostics: { ...cache.diagnostics, sections: undefined, messageDigests: undefined },
      },
    });
  if (cache?.diagnostics && serialized.length > MAX_TRANSCRIPT_CHARS)
    serialized = JSON.stringify({ ...transcript, cache: { ...cache, diagnostics: undefined } });
  // The optional hint must never cost a turn its full-fidelity replay.
  if (cache && serialized.length > MAX_TRANSCRIPT_CHARS)
    serialized = JSON.stringify({ ...transcript, cache: undefined });
  if (serialized.length > MAX_TRANSCRIPT_CHARS) {
    return prefix("size");
  }
  return serialized;
}

/**
 * Capture a compact, text-free prefix hint (version 2) for non-tool-replaying runs (e.g.
 * bot_message) so consecutive runs can pin their exact visible history prefix without storing
 * raw text, tool calls, or tool outputs.
 */
export function captureVisibleHistoryPrefix(
  sent: readonly Message[] | undefined,
  promptId: string | undefined,
  cache: TurnCache | undefined,
): string | undefined {
  if (!sent || !cache) return undefined;
  const tagged = sent as readonly Tagged[];
  const lastHistory = lastHistoryIndex(tagged);
  if (lastHistory < 0) return undefined;
  const anchorId = tagged[lastHistory]?.rakazoMessageId ?? promptId;
  if (!anchorId) return undefined;
  const inclusive = Boolean(tagged[lastHistory]?.rakazoMessageId);
  const count = lastHistory + 1;
  // makeTurnCache computes latest.prefix directly from hashes.slice(0, lastHistory + 1),
  // even when mid-turn system notices (e.g. find_tool) were inserted after lastHistory.
  const digest = cache.count === count ? cache.digest : cache.diagnostics?.latest?.prefix;
  if (!digest) return undefined;
  const diagnostics = cache.diagnostics
    ? {
        route: cache.diagnostics.route,
        system: cache.diagnostics.system,
        sections: cache.diagnostics.sections,
        tools: cache.diagnostics.tools,
        history: cache.diagnostics.history,
        messageDigests: cache.diagnostics.messageDigests?.slice(0, count),
        inputTokens: cache.diagnostics.inputTokens,
        upstream: cache.diagnostics.upstream,
      }
    : undefined;
  const record = JSON.stringify({
    version: 2,
    promptId: anchorId,
    cache: {
      startedAt: cache.startedAt,
      count,
      digest,
      ...(diagnostics ? { diagnostics } : {}),
      shortened: cache.shortened.filter((i) => i < count),
      ...(cache.stripped?.length ? { stripped: cache.stripped.filter((i) => i < count) } : {}),
      ...(inclusive ? { inclusive: true } : {}),
    },
  });
  return record.length <= MAX_TRANSCRIPT_CHARS ? record : undefined;
}

/** The parts replay and the providers read, each with the fields they use. */
const Parts = z.array(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
    z.object({ type: z.literal("thinking"), thinking: z.string() }).passthrough(),
    z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }).passthrough(),
    z
      .object({
        type: z.literal("toolCall"),
        id: z.string(),
        name: z.string(),
        arguments: z.record(z.string(), z.unknown()),
      })
      .passthrough(),
  ]),
);

const StoredMessage = z.discriminatedUnion("role", [
  // Only a person's turn can be plain text; the model's and a tool's are lists of parts.
  z.object({ role: z.literal("user"), content: z.union([z.string(), Parts]) }).passthrough(),
  z.object({ role: z.literal("assistant"), content: Parts }).passthrough(),
  z
    .object({
      role: z.literal("toolResult"),
      toolCallId: z.string(),
      toolName: z.string(),
      content: Parts,
    })
    .passthrough(),
]);

const StoredTurnSchema = z.object({
  version: z.literal(1),
  cache: TurnCacheSchema.optional().catch(undefined),
  represents: z.array(z.string()),
  // A turn ends in the model's reply; one that does not is not a turn this runtime wrote.
  messages: z
    .array(StoredMessage)
    .min(2)
    .refine((messages) => messages.at(-1)?.role === "assistant"),
  prompt: z
    .object({
      at: z.number().int().nonnegative(),
      id: z.string(),
      afterReply: z.string().optional(),
    })
    .optional(),
});

const HistoryPrefix = z.object({
  version: z.literal(2),
  promptId: z.string(),
  afterReply: z.string().optional(),
  cache: TurnCacheSchema,
});
const RecordSchema = z.discriminatedUnion("version", [StoredTurnSchema, HistoryPrefix]);

export type StoredTurn = Pick<TurnTranscript, "represents" | "messages" | "prompt" | "cache">;

/** A stored turn's messages and the history it stands for, or none when it cannot be read. */
export function readTurnTranscript(
  serialized: string | undefined,
): StoredTurn | z.infer<typeof HistoryPrefix> | undefined {
  if (!serialized) return undefined;
  let parsed: ReturnType<typeof RecordSchema.safeParse> | undefined;
  try {
    parsed = RecordSchema.safeParse(JSON.parse(serialized));
  } catch {
    parsed = undefined;
  }
  if (!parsed?.success) {
    getLogger().warn("Stored turn transcript could not be read; replaying from the reply");
    return undefined;
  }
  const turn = parsed.data;
  if (turn.version === 2) return turn;
  return {
    represents: turn.represents,
    cache: turn.cache,
    messages: turn.messages as unknown as Message[],
    ...(turn.prompt ? { prompt: turn.prompt } : {}),
  };
}

/** Where a text sits in a stored turn, so each can be treated as its kind is elsewhere. */
export type TurnTextKind = "prompt" | "reply" | "arguments" | "result";

/**
 * The stored turn with `change` applied to each text it holds (after `changeArguments` to each
 * call's arguments), or none when it cannot be read or `keep` refuses one of its tool calls.
 */
export function mapTurnTranscript(
  serialized: string,
  change: (text: string, kind: TurnTextKind) => string,
  keep: (toolName: string) => boolean = () => true,
  changeArguments: (args: Record<string, unknown>) => Record<string, unknown> = (args) => args,
): string | undefined {
  const turn = readTurnTranscript(serialized);
  if (!turn) return undefined;
  if ("promptId" in turn) return JSON.stringify(turn);
  if (turnToolNames(turn.messages, { reached: true }).some((name) => !keep(name))) return undefined;
  const deep = (value: unknown): unknown =>
    typeof value === "string"
      ? change(value, "arguments")
      : Array.isArray(value)
        ? value.map(deep)
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deep(item)]))
          : value;
  const messages = turn.messages.map((message): Message => {
    const kind: TurnTextKind =
      message.role === "user" ? "prompt" : message.role === "toolResult" ? "result" : "reply";
    if (typeof message.content === "string")
      return { ...message, content: change(message.content, kind) } as Message;
    return {
      ...message,
      content: (message.content as Part[]).flatMap((part): Part[] => {
        if (part.type === "text") return [{ ...part, text: change(part.text, kind) }];
        // Reasoning is signed as written: one that had to change goes, rather than be rejected
        // on every later turn.
        if (part.type === "thinking")
          return change(part.thinking, kind) === part.thinking ? [part] : [];
        if (part.type === "toolCall")
          return [
            { ...part, arguments: deep(changeArguments(part.arguments)) as typeof part.arguments },
          ];
        return [part];
      }),
    } as Message;
  });
  return JSON.stringify({ ...turn, version: 1, messages });
}

/**
 * Every tool the turn called, by the name the model called it, and with `reached` also each tool
 * it reached through another (use_tool names the one it runs in its arguments).
 */
export function turnToolNames(
  messages: readonly Message[],
  options: { reached?: boolean } = {},
): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((part) => {
          if (part.type !== "toolCall") return [];
          const inner = part.arguments?.name;
          return options.reached && part.name === USE_TOOL && typeof inner === "string"
            ? [part.name, inner]
            : [part.name];
        })
      : [],
  );
}

/**
 * The text of every tool result a stored turn hands the model, oldest first, or none when it
 * cannot be read (the turn then replays from its reply).
 */
export function turnTranscriptResults(serialized: string | undefined): string[] | undefined {
  const turn = readTurnTranscript(serialized);
  if (!turn || "promptId" in turn) return undefined;
  return turn.messages.flatMap((message) =>
    message.role === "toolResult"
      ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );
}
