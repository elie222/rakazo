import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import { CURRENT_TURN_DATA_LEAD } from "../../runs/assembly/run-instructions.prompt.js";
import { messageText } from "./context-pruning.js";
import type { Prepared } from "./runtime-context.js";
import { TURN_DATA_UNCHANGED } from "./runtime-context.prompt.js";
import type { Size } from "./turn-cache.js";

const FIELDS = ["durableMemory", "openScratchpad"] as const;
/** Shorter values cost about as much as the note that would replace them. */
const MIN_SHARED_CHARS = 256;

type TurnData = Record<string, unknown>;

function readTurnData(message: Message): { json: string; data: TurnData } | undefined {
  if (message.role !== "user") return;
  const content = messageText(message);
  const lead = content.lastIndexOf(CURRENT_TURN_DATA_LEAD);
  if (lead < 0) return;
  const start = lead + CURRENT_TURN_DATA_LEAD.length;
  const end = content.indexOf("\n", start);
  const json = content.slice(start, end < 0 ? undefined : end);
  try {
    const data: unknown = JSON.parse(json);
    return data && typeof data === "object" ? { json, data: data as TurnData } : undefined;
  } catch {
    return;
  }
}

/** The newest value written out in full, which is the one an "unchanged" note stands for. */
function latestValue(messages: readonly Message[], field: string): unknown {
  for (let index = messages.length - 1; index >= 0; index--) {
    const value = readTurnData(messages[index]!)?.data[field];
    if (value !== undefined && value !== TURN_DATA_UNCHANGED) return value;
  }
}

/** The live prompt, when it carries turn data: replayed turns are marked as history. */
function turnDataPrompt(messages: readonly Message[]): number {
  return messages.findIndex(
    (message) =>
      !(message as Message & { rakazoHistory?: true }).rakazoHistory &&
      readTurnData(message) !== undefined,
  );
}

/**
 * Replayed turns keep the memory and scratchpad they were sent with. The live prompt points at the
 * newest copy in `messages` when it is identical, and otherwise carries its own in full. `source`
 * is the transcript `messages` was selected from: it still holds a copy that selection dropped.
 */
export function shareTurnData(
  messages: Message[],
  source: readonly Message[],
  share = true,
): Message[] {
  const at = turnDataPrompt(messages);
  if (at < 0) return messages;
  const prompt = messages[at]!;
  const { json, data } = readTurnData(prompt)!;
  const next = { ...data };
  for (const field of FIELDS) {
    const value =
      data[field] === TURN_DATA_UNCHANGED
        ? latestValue(source.slice(0, turnDataPrompt(source)), field)
        : data[field];
    if (typeof value !== "string" || value.length < MIN_SHARED_CHARS) continue;
    next[field] =
      share && latestValue(messages.slice(0, at), field) === value ? TURN_DATA_UNCHANGED : value;
  }
  const written = JSON.stringify(next);
  if (written === json) return messages;
  const rewrite = (text: string) => {
    const start = text.lastIndexOf(json);
    return start < 0 ? text : text.slice(0, start) + written + text.slice(start + json.length);
  };
  const content =
    typeof prompt.content === "string"
      ? rewrite(prompt.content)
      : prompt.content.map((part) =>
          part.type === "text" ? { ...part, text: rewrite(part.text) } : part,
        );
  return messages.with(at, { ...prompt, content } as Message);
}

/** Shares turn data in each prepared request, and remembers the live prompt as last sent. */
export function createTurnDataSharing(policy: {
  measure(ctx: Context, messages: Message[]): Size;
  rebuild(ctx: Context, model: Model<Api>, reserve: number): Prepared;
  windowOf(model: Model<Api>): number;
}) {
  let sent: { source: string; message: Message } | undefined;
  return {
    /** Points repeated data at the copy the selection kept, or writes it out when none was. */
    apply(ctx: Context, model: Model<Api>, reserve: number, built: Prepared): Prepared {
      const messages = shareTurnData(built.context.messages, ctx.messages);
      if (messages === built.context.messages) return built;
      const estimatedInputTokens = policy.measure(ctx, messages).tokens;
      // Selection counted the short form. Select again when the full one does not fit.
      if (
        estimatedInputTokens > built.decision.estimatedInputTokens &&
        estimatedInputTokens > policy.windowOf(model) - reserve
      ) {
        const full = shareTurnData(ctx.messages, ctx.messages, false);
        return policy.rebuild({ ...ctx, messages: full }, model, reserve);
      }
      return {
        ...built,
        context: { ...built.context, messages },
        decision: { ...built.decision, estimatedInputTokens },
      };
    },
    /** Puts back the prompt as sent, so its pointer never counts as a change. */
    restore(ctx: Context, source: readonly string[]): Context {
      const at = turnDataPrompt(ctx.messages);
      return sent && sent.source === source[at]
        ? { ...ctx, messages: ctx.messages.with(at, sent.message) }
        : ctx;
    },
    record(messages: readonly Message[], original: Context, source: readonly string[]) {
      const message = messages[turnDataPrompt(messages)];
      sent = message && { source: source[turnDataPrompt(original.messages)]!, message };
    },
  };
}
