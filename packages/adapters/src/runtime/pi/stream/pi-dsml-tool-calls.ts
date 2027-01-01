import { randomUUID } from "node:crypto";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  JsonObject,
  ToolCall,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

const DSML_KEYWORDS = ["function_calls", "calls", "invoke"] as const;
const DSML_BLOCK_START = /<\s*[｜|]\s*DSML\s*[｜|]\s*(?:function_calls|calls|invoke\b)/g;
const DSML_CONTAINER_OPEN = /^<\s*[｜|]\s*DSML\s*[｜|]\s*(function_calls|calls)\s*>/;
const DSML_INVOKE_OPEN = /<\s*[｜|]\s*DSML\s*[｜|]\s*invoke\b([^>]*)>/g;
const DSML_INVOKE_CLOSE = /<\/\s*[｜|]\s*DSML\s*[｜|]\s*invoke\s*>/g;
const DSML_PARAM =
  /<\s*[｜|]\s*DSML\s*[｜|]\s*parameter\b([^>]*)>([\s\S]*?)<\/\s*[｜|]\s*DSML\s*[｜|]\s*parameter\s*>/g;
const ATTR_NAME = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/;
const ATTR_STRING = /\bstring\s*=\s*(?:"([^"]*)"|'([^']*)')/;

function readAttr(attrs: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(attrs);
  return match ? (match[1] ?? match[2]) : undefined;
}

function isInsideCodeFence(text: string): boolean {
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!match) continue;
    const marker = match[1]!;
    if (!fence) {
      fence = marker;
    } else if (
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      /^\s*$/.test(line.slice(match[0].length))
    ) {
      fence = undefined;
    }
  }
  return fence !== undefined;
}

function isPartialDsmlPrefix(tail: string): boolean {
  if (!tail.startsWith("<")) return false;
  const match = /^<\s*(?:([｜|])\s*(?:([A-Za-z]+)(?:\s*([｜|])\s*([A-Za-z_]*))?)?)?$/.exec(tail);
  if (!match) return false;
  const [, pipe1, dsml, pipe2, keyword] = match;
  if (!pipe1 || !dsml) return true;
  if (!pipe2) return "DSML".startsWith(dsml);
  if (dsml !== "DSML") return false;
  if (!keyword) return true;
  return DSML_KEYWORDS.some((kw) => kw.startsWith(keyword));
}

function findDsmlStart(text: string, fromIndex: number): number {
  DSML_BLOCK_START.lastIndex = fromIndex;
  for (;;) {
    const match = DSML_BLOCK_START.exec(text);
    if (!match) return -1;
    if (!isInsideCodeFence(text.slice(0, match.index))) return match.index;
  }
}

function findSafeEmitEnd(text: string, emittedLength: number): number {
  const lastLt = text.lastIndexOf("<");
  if (
    lastLt >= emittedLength &&
    isPartialDsmlPrefix(text.slice(lastLt)) &&
    !isInsideCodeFence(text.slice(0, lastLt))
  ) {
    return lastLt;
  }
  return text.length;
}

function parseDsmlValue(raw: string, stringAttr: string | undefined): unknown {
  if (stringAttr === "true") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return raw;
  }
}

function parseInvokes(
  body: string,
  toolNames: ReadonlySet<string>,
  allowTruncated: boolean,
): ToolCall[] {
  const calls: ToolCall[] = [];
  const opens: Array<{ index: number; bodyStart: number; attrs: string }> = [];
  DSML_INVOKE_OPEN.lastIndex = 0;
  for (;;) {
    const match = DSML_INVOKE_OPEN.exec(body);
    if (!match) break;
    opens.push({
      index: match.index,
      bodyStart: match.index + match[0].length,
      attrs: match[1] ?? "",
    });
  }
  for (let i = 0; i < opens.length; i += 1) {
    const open = opens[i]!;
    const name = readAttr(open.attrs, ATTR_NAME);
    if (!name || !toolNames.has(name)) continue;
    const nextOpenIndex = opens[i + 1]?.index ?? body.length;
    DSML_INVOKE_CLOSE.lastIndex = open.bodyStart;
    const close = DSML_INVOKE_CLOSE.exec(body);
    const closed = close !== null && close.index < nextOpenIndex;
    const invokeBody = body.slice(open.bodyStart, closed ? close.index : nextOpenIndex);
    const args: JsonObject = {};
    let paramCount = 0;
    DSML_PARAM.lastIndex = 0;
    for (;;) {
      const param = DSML_PARAM.exec(invokeBody);
      if (!param) break;
      const paramName = readAttr(param[1] ?? "", ATTR_NAME);
      if (!paramName) continue;
      const stringAttr = readAttr(param[1] ?? "", ATTR_STRING);
      args[paramName] = parseDsmlValue(param[2] ?? "", stringAttr) as JsonObject[string];
      paramCount += 1;
    }
    if (!closed && !allowTruncated && paramCount === 0 && invokeBody.trim().length > 0) {
      continue;
    }
    calls.push({
      type: "toolCall",
      id: `call_dsml_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      name,
      arguments: args,
    });
  }
  return calls;
}

interface ExtractedDsml {
  text: string;
  toolCalls: ToolCall[];
}

/**
 * Extracts raw DeepSeek DSML tool-call markup (`<｜DSML｜calls>` / `<｜DSML｜function_calls>` /
 * `<｜DSML｜invoke>`) from assistant text when the upstream provider failed to parse it into
 * structured tool calls. Only invokes naming an active tool outside fenced code blocks are
 * converted; anything else is left untouched in the text.
 */
export function extractDsmlToolCalls(
  raw: string,
  toolNames: ReadonlySet<string>,
  allowTruncated = false,
): ExtractedDsml {
  if (toolNames.size === 0 || !raw.includes("DSML")) {
    return { text: raw, toolCalls: [] };
  }
  const toolCalls: ToolCall[] = [];
  let kept = "";
  let cursor = 0;
  for (;;) {
    const start = findDsmlStart(raw, cursor);
    if (start === -1) break;
    const rest = raw.slice(start);
    const containerMatch = DSML_CONTAINER_OPEN.exec(rest);
    let spanEnd = raw.length;
    let body: string;
    if (containerMatch) {
      const tag = containerMatch[1]!;
      const bodyStart = start + containerMatch[0].length;
      const closeRe = new RegExp(`<\\/\\s*[｜|]\\s*DSML\\s*[｜|]\\s*${tag}\\s*>`, "g");
      closeRe.lastIndex = bodyStart;
      const closeMatch = closeRe.exec(raw);
      body = raw.slice(bodyStart, closeMatch ? closeMatch.index : raw.length);
      spanEnd = closeMatch ? closeMatch.index + closeMatch[0].length : raw.length;
    } else {
      DSML_INVOKE_CLOSE.lastIndex = start;
      const closeMatch = DSML_INVOKE_CLOSE.exec(raw);
      spanEnd = closeMatch ? closeMatch.index + closeMatch[0].length : raw.length;
      body = raw.slice(start, spanEnd);
    }
    const parsed = parseInvokes(body, toolNames, allowTruncated);
    if (parsed.length > 0) {
      kept += raw.slice(cursor, start).trimEnd();
      toolCalls.push(...parsed);
    } else {
      kept += raw.slice(cursor, spanEnd);
    }
    cursor = spanEnd;
  }
  if (toolCalls.length === 0) return { text: raw, toolCalls: [] };
  const tail = raw.slice(cursor);
  if (tail.trim()) {
    kept += kept && !/\s$/.test(kept) && !/^\s/.test(tail) ? `\n${tail}` : tail;
  }
  return { text: kept.trim() ? kept : "", toolCalls };
}

type FinalizedTextBlock = { remainingText: string; toolCalls: ToolCall[] };

function rewriteMessage(
  message: AssistantMessage,
  toolNames: ReadonlySet<string>,
  finalized?: ReadonlyMap<number, FinalizedTextBlock>,
): AssistantMessage {
  const allowTruncated = message.stopReason === "length";
  let changed = false;
  let addedToolCalls = false;
  const content: AssistantMessage["content"] = [];
  for (let i = 0; i < message.content.length; i += 1) {
    const block = message.content[i]!;
    if (block.type !== "text") {
      content.push(block);
      continue;
    }
    const recorded = finalized?.get(i);
    if (recorded) {
      if (recorded.toolCalls.length > 0) {
        changed = true;
        addedToolCalls = true;
        if (recorded.remainingText) content.push({ ...block, text: recorded.remainingText });
        content.push(...recorded.toolCalls);
      } else {
        content.push(block);
      }
      continue;
    }
    const extracted = extractDsmlToolCalls(block.text, toolNames, allowTruncated);
    if (extracted.toolCalls.length > 0) {
      changed = true;
      addedToolCalls = true;
      if (extracted.text) content.push({ ...block, text: extracted.text });
      content.push(...extracted.toolCalls);
    } else {
      content.push(block);
    }
  }
  if (!changed) return message;
  return {
    ...message,
    content,
    ...(addedToolCalls && message.stopReason === "stop" ? { stopReason: "toolUse" as const } : {}),
  };
}

/**
 * Intercepts raw DeepSeek DSML tool-call markup streamed in assistant text blocks, holds back
 * the markup so it never flashes in the UI, and converts it into structured `ToolCall` blocks
 * so the agent loop executes the intended tools normally.
 */
export function parseDsmlToolCalls(
  stream: AssistantMessageEventStream,
  tools: readonly { name: string }[],
): AssistantMessageEventStream {
  if (tools.length === 0) return stream;
  const toolNames = new Set(tools.map((tool) => tool.name));
  let resolvedFinal: AssistantMessage | undefined;

  class DsmlStream extends AssistantMessageEventStream {
    override async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
      const finalized = new Map<number, FinalizedTextBlock>();
      let contentShift = 0;
      let seenUpstreamBlocks = 0;
      let active:
        | {
            upstreamIndex: number;
            downstreamIndex: number;
            rawText: string;
            emittedText: string;
            textStarted: boolean;
            capturingDsml: boolean;
            pendingEnd: boolean;
          }
        | undefined;

      const buildPartial = (base: AssistantMessage): AssistantMessage => {
        const content: AssistantMessage["content"] = [];
        const limit = Math.min(base.content.length, seenUpstreamBlocks);
        for (let i = 0; i < limit; i += 1) {
          const block = base.content[i]!;
          if (active && i === active.upstreamIndex && block.type === "text") {
            if (active.textStarted) {
              content.push({ ...block, text: active.emittedText });
            }
            continue;
          }
          const recorded = finalized.get(i);
          if (recorded && block.type === "text") {
            if (recorded.toolCalls.length > 0) {
              if (recorded.remainingText) content.push({ ...block, text: recorded.remainingText });
              content.push(...recorded.toolCalls);
            } else {
              content.push(block);
            }
            continue;
          }
          content.push(block);
        }
        return { ...base, content };
      };

      const flushExtracted = function* (
        state: NonNullable<typeof active>,
        extracted: ExtractedDsml,
        basePartial: AssistantMessage,
      ): Generator<AssistantMessageEvent> {
        if (extracted.toolCalls.length > 0) {
          if (extracted.text && !state.textStarted) {
            state.textStarted = true;
            yield {
              type: "text_start",
              contentIndex: state.downstreamIndex,
              partial: buildPartial(basePartial),
            };
            state.emittedText = extracted.text;
            yield {
              type: "text_delta",
              contentIndex: state.downstreamIndex,
              delta: extracted.text,
              partial: buildPartial(basePartial),
            };
          } else if (state.textStarted && extracted.text.length > state.emittedText.length) {
            const extra = extracted.text.startsWith(state.emittedText)
              ? extracted.text.slice(state.emittedText.length)
              : "";
            if (extra) {
              state.emittedText = extracted.text;
              yield {
                type: "text_delta",
                contentIndex: state.downstreamIndex,
                delta: extra,
                partial: buildPartial(basePartial),
              };
            }
          }
          if (state.textStarted) {
            state.emittedText = extracted.text;
            yield {
              type: "text_end",
              contentIndex: state.downstreamIndex,
              content: extracted.text,
              partial: buildPartial(basePartial),
            };
          }
          const emittedCalls: ToolCall[] = [];
          const baseIndex = state.downstreamIndex + (state.textStarted ? 1 : 0);
          finalized.set(state.upstreamIndex, {
            remainingText: state.textStarted ? extracted.text : "",
            toolCalls: emittedCalls,
          });
          active = undefined;
          for (let j = 0; j < extracted.toolCalls.length; j += 1) {
            const toolCall = extracted.toolCalls[j]!;
            const idx = baseIndex + j;
            emittedCalls.push(toolCall);
            const partial = buildPartial(basePartial);
            yield { type: "toolcall_start", contentIndex: idx, partial };
            yield { type: "toolcall_end", contentIndex: idx, toolCall, partial };
          }
          contentShift += extracted.toolCalls.length - (state.textStarted ? 0 : 1);
          return;
        }
        // False positive (e.g. DSML naming an unknown tool): flush held text normally.
        const remaining = state.rawText.slice(state.emittedText.length);
        if (!state.textStarted) {
          state.textStarted = true;
          yield {
            type: "text_start",
            contentIndex: state.downstreamIndex,
            partial: buildPartial(basePartial),
          };
        }
        if (remaining) {
          state.emittedText = state.rawText;
          yield {
            type: "text_delta",
            contentIndex: state.downstreamIndex,
            delta: remaining,
            partial: buildPartial(basePartial),
          };
        }
        yield {
          type: "text_end",
          contentIndex: state.downstreamIndex,
          content: state.rawText,
          partial: buildPartial(basePartial),
        };
        finalized.set(state.upstreamIndex, { remainingText: state.rawText, toolCalls: [] });
        active = undefined;
      };

      for await (const event of stream) {
        if (event.type === "start") {
          yield { ...event, partial: { ...event.partial, content: [] } };
          continue;
        }
        if (event.type === "text_start") {
          seenUpstreamBlocks = Math.max(seenUpstreamBlocks, event.contentIndex + 1);
          active = {
            upstreamIndex: event.contentIndex,
            downstreamIndex: event.contentIndex + contentShift,
            rawText: "",
            emittedText: "",
            textStarted: false,
            capturingDsml: false,
            pendingEnd: false,
          };
          continue;
        }
        if (event.type === "text_delta" && active && event.contentIndex === active.upstreamIndex) {
          active.rawText += event.delta;
          if (active.capturingDsml) continue;
          const dsmlStart = findDsmlStart(active.rawText, active.emittedText.length);
          if (dsmlStart !== -1) {
            active.capturingDsml = true;
            const before = active.rawText.slice(active.emittedText.length, dsmlStart);
            if (before && (active.textStarted || before.trim().length > 0)) {
              const trimmed = before.trimEnd();
              if (trimmed) {
                if (!active.textStarted) {
                  active.textStarted = true;
                  yield {
                    type: "text_start",
                    contentIndex: active.downstreamIndex,
                    partial: buildPartial(event.partial),
                  };
                }
                active.emittedText += trimmed;
                yield {
                  type: "text_delta",
                  contentIndex: active.downstreamIndex,
                  delta: trimmed,
                  partial: buildPartial(event.partial),
                };
              }
            }
            continue;
          }
          const safeEnd = findSafeEmitEnd(active.rawText, active.emittedText.length);
          const chunk = active.rawText.slice(active.emittedText.length, safeEnd);
          if (!chunk) continue;
          // Hold leading whitespace until non-whitespace arrives so a DSML block preceded by
          // a newline never opens an empty text block.
          if (!active.textStarted && chunk.trim().length === 0) continue;
          if (!active.textStarted) {
            active.textStarted = true;
            yield {
              type: "text_start",
              contentIndex: active.downstreamIndex,
              partial: buildPartial(event.partial),
            };
          }
          active.emittedText = active.rawText.slice(0, safeEnd);
          yield {
            type: "text_delta",
            contentIndex: active.downstreamIndex,
            delta: chunk,
            partial: buildPartial(event.partial),
          };
          continue;
        }
        if (event.type === "text_end" && active && event.contentIndex === active.upstreamIndex) {
          if (event.content.length >= active.rawText.length) active.rawText = event.content;
          if (active.capturingDsml) {
            const extracted = extractDsmlToolCalls(active.rawText, toolNames, false);
            if (extracted.toolCalls.length > 0) {
              yield* flushExtracted(active, extracted, event.partial);
            } else {
              // Wait for done/error so we know whether stopReason === "length" truncated the block.
              active.pendingEnd = true;
            }
            continue;
          }
          // No DSML seen: flush any held tail and close the text block normally.
          yield* flushExtracted(active, { text: active.rawText, toolCalls: [] }, event.partial);
          continue;
        }
        if (event.type === "done" || event.type === "error") {
          const message = event.type === "done" ? event.message : event.error;
          if (active) {
            const allowTruncated = message.stopReason === "length";
            const extracted = active.capturingDsml
              ? extractDsmlToolCalls(active.rawText, toolNames, allowTruncated)
              : { text: active.rawText, toolCalls: [] };
            if (event.type === "done" || extracted.toolCalls.length > 0) {
              yield* flushExtracted(active, extracted, message);
            } else {
              active = undefined;
            }
          }
          const rewritten = rewriteMessage(message, toolNames, finalized);
          resolvedFinal = rewritten;
          if (event.type === "done") {
            const reason =
              rewritten.stopReason === "toolUse" && event.reason === "stop"
                ? ("toolUse" as const)
                : event.reason;
            yield { ...event, reason, message: rewritten };
          } else {
            yield { ...event, error: rewritten };
          }
          continue;
        }
        if ("contentIndex" in event) {
          seenUpstreamBlocks = Math.max(seenUpstreamBlocks, event.contentIndex + 1);
          yield {
            ...event,
            contentIndex: event.contentIndex + contentShift,
            partial: buildPartial(event.partial),
          };
          continue;
        }
        yield event;
      }
    }

    override result(): Promise<AssistantMessage> {
      return stream.result().then((message) => resolvedFinal ?? rewriteMessage(message, toolNames));
    }
  }

  return new DsmlStream();
}
