import type { AgentContextStrategy } from "@rakazo/adapter-kit";
import {
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  MODEL_REQUIRED_CONTEXT_ERROR,
  shortenedTextLength,
  sliceWellFormed,
  textBoundary,
  truncatePlainText,
  VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
} from "@rakazo/core";
import type { VerbatimMcpServers } from "../../mcp/verbatim-mcp-result.js";
import { isVerbatimToolResult, toolCallIdentity } from "../../mcp/verbatim-mcp-result.js";
import {
  SECRET_PAGE_GET_ONLY_NOTE,
  SECRET_PAGE_READ_ON_NOTE,
} from "../../secrets/bot-secret-request.prompt.js";
import { USE_TOOL } from "../../tools/bridge-tool-names.js";
import { providerContextPrefix } from "./context-cache-tracker.js";
import {
  OMITTED_AFTER_USE,
  OMITTED_BEFORE_USE,
  OMITTED_TEXT_BEFORE_USE,
} from "./runtime-context.prompt.js";
import { shortenToolResultPage } from "./tool-result-recovery.js";
import { RECOVERABLE_TEXT_OMITTED } from "./tool-result-recovery.prompt.js";
import { READ_TOOL_RESULT } from "./tool-result-recovery.tool-definition.js";

export type ContextStrategy = AgentContextStrategy;
export interface ContextMessage {
  role: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  sections?: Record<string, string | null>;
  toolsAdded?: unknown;
  toolsRemoved?: unknown;
}
export interface ContextBudget {
  contextWindow: number;
  outputReserve: number;
  systemPrompt: string;
  tools: unknown;
  /** Additional context the runtime sends outside the selected messages. */
  extraContext?: string | ContextMessage;
  /** Adapter-specific image planning estimate. Images without one count their serialized bytes. */
  imageTokens?: number | ((image: object) => number | undefined);
  /** The estimate of everything above but the images, when the caller already has it. */
  fixedTokens?: number;
}
export interface ContextSelectionOptions {
  budget: ContextBudget;
  /** One message's estimate, for a caller that keeps them between selections. */
  messageTokens?: (message: ContextMessage) => number;
  strategy: ContextStrategy;
  /** Never drop current request, steering, approvals or authoritative constraints. */
  protectedIndexes?: readonly number[];
  toolResultRecoveryNotice?: (toolCallId: string, shortenedFrom?: string) => string | undefined;
  recentExchanges?: number;
  /** A user message that rides along with an exchange (a recalled-memory note) without being one. */
  notAnExchange?: (message: ContextMessage) => boolean;
  /**
   * Exchanges older than recentExchanges stay while the messages before index `before`, where
   * the current request starts, fit `tokens`. With `anchor`, the kept history starts at the
   * latest message it accepts at or before where it would start, up to `tokens` further back,
   * so the start holds across requests instead of moving with every new exchange.
   */
  earlier?: { before: number; tokens: number; anchor?: (message: ContextMessage) => boolean };
  cacheWarmth?: "likely-warm" | "likely-cold" | "unknown";
  /** Cost of the synthetic user opener if the selected transcript starts with an assistant. */
  leadingUserTokens?: number;
  /** Keep tool protocol intact while shortening oversized result bodies. */
  truncateToolResults?: boolean;
  /** Servers that asked to keep tool results whole. Those results are never cut. */
  verbatimMcpServers?: VerbatimMcpServers;
  /** Keeps native Composio tool results whole too. */
  verbatimManagedResults?: boolean;
}
const CONTEXT_OVERFLOW_ERRORS = {
  instructions_and_tools: MODEL_CONTEXT_TOO_SMALL_ERROR,
  protected_turn: MODEL_REQUIRED_CONTEXT_ERROR,
  whole_tool_result: VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
};

type ContextOverflowReason = keyof typeof CONTEXT_OVERFLOW_ERRORS;
interface ContextOverflow {
  reason: ContextOverflowReason;
  contextWindow: number;
  outputReserve: number;
  fixedTokens: number;
  protectedTokens: number;
  protectedToolStepTokens: number;
  protectedToolResults: number;
  protectedHistoryResults: number;
}

export class ContextBudgetError extends Error {
  constructor(public readonly budget: ContextOverflow) {
    super(CONTEXT_OVERFLOW_ERRORS[budget.reason]);
    this.name = "ContextBudgetError";
  }
}
function imageBlocks(value: unknown): object[] {
  const found: object[] = [];
  const visitMessage = (message: unknown) => {
    if (!message || typeof message !== "object") return;
    if (
      "role" in message &&
      (message.role === "user" || message.role === "toolResult") &&
      "content" in message &&
      Array.isArray(message.content)
    ) {
      for (const part of message.content) {
        if (part && typeof part === "object" && "type" in part && part.type === "image")
          found.push(part);
      }
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === "object" && "type" in item && item.type === "image")
        found.push(item);
      else visitMessage(item);
    }
  } else if (
    value &&
    typeof value === "object" &&
    "messages" in value &&
    Array.isArray(value.messages)
  ) {
    for (const message of value.messages) visitMessage(message);
  } else visitMessage(value);
  return found;
}
/** Deliberately low count, about five characters a token, for text that must never be overcharged. */
export function lowTextTokens(text: string): number {
  return Math.floor(text.length / 5);
}

/**
 * Provider-neutral token estimate for text, without a tokenizer. The weights were calibrated
 * against cl100k, o200k, Llama 3, Qwen 2.5 and Mistral's original tokenizer, landing at or a
 * little above the least efficient of them for prose, code, JSON, IDs and non-Latin scripts:
 * about 3.3 ASCII characters per token (English prose is nearer 4.5), one token per digit and
 * per camelCase or letter-digit boundary (IDs, hashes, base64), 0.6 per accented Latin, Greek
 * or Cyrillic letter, and 1.25 per UTF-16 unit of other scripts and emoji. Byte-level
 * tokenizers never exceed one token per UTF-8 byte, so that bounds the estimate.
 */
export function estimateTextTokens(text: string): number {
  let total = 0;
  let previous = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    // 1 lowercase, 2 uppercase, 3 digit, 0 anything else.
    const kind =
      code >= 97 && code <= 122
        ? 1
        : code >= 65 && code <= 90
          ? 2
          : code >= 48 && code <= 57
            ? 3
            : 0;
    if (code >= 128) total += code < 0x0590 ? 0.6 : 1.25;
    else if (kind === 3) total += 1;
    else if (kind === 0 && code > 32 && code < 127) total += 0.4;
    else total += 0.3;
    if (
      (previous === 1 && kind === 2) ||
      (previous === 3 && (kind === 1 || kind === 2)) ||
      ((previous === 1 || previous === 2) && kind === 3)
    )
      total += 1;
    previous = kind;
  }
  return Math.min(Math.ceil(total), Buffer.byteLength(text, "utf8"));
}
/** Text estimate plus framing. Actual user/tool image blocks receive an adapter estimate;
 * images without one keep a serialized byte count, and image-shaped tool arguments remain text.
 */
export function estimateContextTokens(
  value: unknown,
  imageTokens?: ContextBudget["imageTokens"],
): number {
  const images = new Set<object>();
  let imageTotal = 0;
  for (const image of imageBlocks(value)) {
    const estimate =
      imageTokens === undefined
        ? undefined
        : typeof imageTokens === "number"
          ? imageTokens
          : imageTokens(image);
    images.add(image);
    imageTotal +=
      estimate !== undefined && Number.isFinite(estimate) && estimate > 0
        ? estimate
        : Buffer.byteLength(JSON.stringify(image), "utf8");
  }
  const serialized =
    JSON.stringify(value, (_key, item: unknown) =>
      item && typeof item === "object" && images.has(item) ? { type: "image" } : item,
    ) ?? "";
  return estimateTextTokens(serialized) + imageTotal + 16;
}
function fixedTokens(budget: ContextBudget): number {
  for (const value of [
    budget.contextWindow,
    budget.outputReserve,
    typeof budget.imageTokens === "number" ? budget.imageTokens : 0,
  ]) {
    if (!Number.isFinite(value) || value < 0) throw new Error("Invalid context budget");
  }
  if (typeof budget.imageTokens === "number" && budget.imageTokens < 1)
    throw new Error("Invalid image token bound");
  return (
    budget.fixedTokens ??
    estimateContextTokens(budget.systemPrompt) +
      estimateContextTokens(budget.tools) +
      (budget.extraContext ? estimateContextTokens(budget.extraContext) : 0)
  );
}
/** Computes `value` once per message; a message is never changed after a policy has seen it. */
export function oncePerMessage<M extends object, V>(value: (message: M) => V): (message: M) => V {
  const known = new WeakMap<M, { value: V }>();
  return (message) => {
    let entry = known.get(message);
    if (!entry) {
      entry = { value: value(message) };
      known.set(message, entry);
    }
    return entry.value;
  };
}
/** What one message adds to the model's input. */
export function estimateMessageTokens(
  message: ContextMessage,
  imageTokens?: ContextBudget["imageTokens"],
): number {
  return estimateContextTokens(providerContextPrefix("", [], [message]).messages[0], imageTokens);
}
interface HistoryTextReference {
  text: string;
  textOffset: number;
  nextTextOffset: number | null;
  truncated: boolean;
}
function shortenHistoryResult(
  content: unknown,
  size: number,
  tool: { name?: string; arguments?: unknown },
): string | undefined {
  if (tool.name !== "read_history" && tool.name !== "search_history") return;
  const source =
    typeof content === "string"
      ? content
      : Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
        ? content[0].text
        : undefined;
  if (typeof source !== "string") return;
  let payload: {
    untrusted?: boolean;
    messages: HistoryTextReference[];
    runs?: Array<{ outcomes?: HistoryTextReference[] }>;
    snapshots?: Array<{ topic?: string; outcome?: string }>;
    contextTruncated?: boolean;
  };
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  if (payload?.untrusted !== true || !Array.isArray(payload.messages)) return;
  const refs: HistoryTextReference[] = [
    ...payload.messages,
    ...(Array.isArray(payload.runs)
      ? payload.runs.flatMap((run) => (Array.isArray(run?.outcomes) ? run.outcomes : []))
      : []),
  ].filter((ref) => typeof ref?.text === "string" && Number.isInteger(ref.textOffset));
  // Snapshot text is only navigation; original reference offsets retain exact evidence.
  for (const snapshot of Array.isArray(payload.snapshots) ? payload.snapshots : []) {
    if (!snapshot || typeof snapshot !== "object") continue;
    if (typeof snapshot.topic === "string") snapshot.topic = truncatePlainText(snapshot.topic, 80);
    if (typeof snapshot.outcome === "string")
      snapshot.outcome = truncatePlainText(snapshot.outcome, 80);
  }
  payload.contextTruncated = true;
  let encoded = JSON.stringify(payload);
  while (encoded.length > size) {
    const longest = refs.reduce<HistoryTextReference | undefined>(
      (best, ref) =>
        shortenedTextLength(ref.text) > 0 && (!best || ref.text.length > best.text.length)
          ? ref
          : best,
      undefined,
    );
    if (!longest) {
      return JSON.stringify({
        untrusted: true,
        contextTruncated: true,
        needsRetry: true,
        error:
          "History metadata does not fit. Retry the same request with limit 1; no evidence or paging cursor was consumed.",
        retry: {
          ...(tool.arguments && typeof tool.arguments === "object" ? tool.arguments : {}),
          limit: 1,
        },
      });
    }
    longest.text = longest.text.slice(0, shortenedTextLength(longest.text));
    longest.nextTextOffset = longest.textOffset + longest.text.length;
    longest.truncated = true;
    encoded = JSON.stringify(payload);
  }
  return encoded;
}

/** Base64, base64url or hex with no whitespace: encoded bytes, not text a model can read. */
const ENCODED_DATA = /^[A-Za-z0-9+/_-]{129,}={0,2}$/;
/** Strings this short are never cut, and a cut string keeps at least this many characters. */
const SHORT_LEAF = 128;
const KEPT_WHEN_CUT = 64;

interface Leaf {
  parent: Record<string, unknown> | unknown[];
  key: string | number;
  depth: number;
  original: string;
}

/**
 * Keep control fields and JSON shape while marking omitted long evidence strings. Encoded data
 * goes first, then the most deeply nested strings (raw structure such as headers and parts), so
 * the readable fields a result leads with are cut last, and only by as much as the size needs.
 */
function shortenStructuredResult(
  source: string,
  size: number,
  marker = OMITTED_BEFORE_USE,
): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  const holder: Record<string, unknown> = { payload };
  const leaves: Leaf[] = [];
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      // IDs, cursors and routing/action metadata must remain usable exactly as returned.
      if (
        typeof child === "string" &&
        !/(?:id|cursor|token|url|path|name|status|type|query)$/i.test(key)
      ) {
        if (child.length > SHORT_LEAF)
          leaves.push({ parent: value as Record<string, unknown>, key, depth, original: child });
      } else if (child && typeof child === "object") visit(child, depth + 1);
    }
  };
  if (typeof payload === "string") {
    if (payload.length > SHORT_LEAF)
      leaves.push({ parent: holder, key: "payload", depth: 0, original: payload });
  } else visit(payload, 1);
  if (payload && typeof payload === "object" && !Array.isArray(payload))
    (payload as Record<string, unknown>).contextTruncated = true;
  // Track the encoded length by difference: re-encoding the whole payload per cut blocked the
  // event loop for tens of seconds on large connector results.
  let encodedLength = JSON.stringify(holder.payload).length;
  const write = (leaf: Leaf, text: string) => {
    const parent = leaf.parent as Record<string, unknown>;
    const current = parent[leaf.key] as string;
    if (text === current) return;
    encodedLength += JSON.stringify(text).length - JSON.stringify(current).length;
    parent[leaf.key] = text;
  };
  const encoded = new Set(leaves.filter((leaf) => ENCODED_DATA.test(leaf.original)));
  for (const leaf of [...encoded].sort((a, b) => b.original.length - a.original.length)) {
    if (encodedLength <= size) break;
    write(leaf, marker);
  }
  const readable = leaves.filter((leaf) => !encoded.has(leaf));
  const depths = [...new Set(readable.map((leaf) => leaf.depth))].sort((a, b) => b - a);
  for (const depth of depths) {
    if (encodedLength <= size) break;
    const tier = readable
      .filter((leaf) => leaf.depth === depth)
      .sort((a, b) => b.original.length - a.original.length);
    let previousKeep: number | undefined;
    // Escaping makes the encoded saving differ a little from the character count, so re-measure.
    for (let attempt = 0; attempt < 8 && encodedLength > size; attempt++) {
      const saved = tier.reduce(
        (total, leaf) =>
          total +
          leaf.original.length -
          ((leaf.parent as Record<string, unknown>)[leaf.key] as string).length,
        0,
      );
      const keep = evenKeep(
        tier.map((leaf) => leaf.original.length),
        saved + encodedLength - size,
        marker.length + 2,
      );
      if (keep === previousKeep) break;
      previousKeep = keep;
      for (const leaf of tier) write(leaf, cutMiddle(leaf.original, keep, marker) ?? leaf.original);
    }
  }
  return JSON.stringify(holder.payload);
}

/**
 * The most characters each string can keep when the longest ones are cut to the same length and
 * together save `needed`. `lengths` is sorted longest first; a cut costs `markerCost` characters.
 */
function evenKeep(lengths: readonly number[], needed: number, markerCost: number): number {
  let total = 0;
  for (let count = 1; count <= lengths.length; count++) {
    total += lengths[count - 1]!;
    const keep = Math.floor((total - needed) / count) - markerCost;
    const next = lengths[count];
    if (next === undefined || keep >= next - markerCost)
      return Math.max(KEPT_WHEN_CUT, Math.min(keep, lengths[0]!));
  }
  return KEPT_WHEN_CUT;
}

/** The start and end of `text` around the marker, or undefined when that would not shrink it. */
function cutMiddle(text: string, keep: number, marker: string): string | undefined {
  if (text.length <= keep + marker.length + 2) return;
  const head = textBoundary(text, Math.ceil(keep / 2));
  const tail = textBoundary(text, text.length - Math.floor(keep / 2));
  return `${text.slice(0, head)}\n${marker}\n${text.slice(tail)}`;
}

/**
 * MCP results put JSON in a text content part (sometimes beside other parts). Treating that inner
 * JSON as one prose leaf cuts IDs and cursors out of it, so shorten JSON text parts with their own
 * control-preserving rules, shrink sibling parts and outer metadata the same way, and re-wrap.
 * Non-JSON envelopes fall through to the generic path.
 */
export function isJsonTextPart(part: { type?: string; text?: unknown } | undefined): part is {
  type: "text";
  text: string;
} {
  if (part?.type !== "text" || typeof part.text !== "string") return false;
  const trimmed = part.text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(part.text);
    return true;
  } catch {
    return false;
  }
}

function shortenMcpEnvelope(source: string, size: number, marker: string): string | undefined {
  let payload: { content?: Array<{ type?: string; text?: unknown }> } & Record<string, unknown>;
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const originalParts = payload.content;
  if (!Array.isArray(originalParts) || !originalParts.some(isJsonTextPart)) return;

  const wrap = (nextParts: typeof originalParts) =>
    JSON.stringify({ ...payload, content: nextParts });

  // Shrink outer metadata first so the inner budget is not crushed by a large _meta blob.
  const outer = { ...payload };
  delete outer.content;
  delete outer.structuredContent;
  let outerSource = JSON.stringify(outer);
  if (outerSource.length > Math.max(64, Math.floor(size / 4))) {
    const shortenedOuter = shortenStructuredResult(
      outerSource,
      Math.max(64, Math.floor(size / 4)),
      marker,
    );
    if (shortenedOuter !== undefined) {
      Object.assign(payload, JSON.parse(shortenedOuter));
      if (shortenedOuter !== outerSource) payload.contextTruncated = true;
      outerSource = shortenedOuter;
    }
  }

  const structuredSource =
    payload.structuredContent === undefined ? undefined : JSON.stringify(payload.structuredContent);
  // Compute the shell without structuredContent or large shrinkable parts so a large
  // structuredContent (or sibling prose block) does not make `size - shell` negative and
  // collapse the initial budget to 128 characters.
  const emptyShell = JSON.stringify({
    ...payload,
    content: originalParts.map((part) =>
      isJsonTextPart(part) ? { ...part, text: "" } : JSON.stringify(part).length > 128 ? {} : part,
    ),
    ...(structuredSource !== undefined ? { structuredContent: null } : {}),
  });
  const bodyLengths = [
    ...originalParts.filter(isJsonTextPart).map((part) => JSON.stringify(part.text).length),
    ...(structuredSource !== undefined ? [structuredSource.length] : []),
  ];
  const available = Math.max(128, size - emptyShell.length);
  const equalShare = Math.floor(available / Math.max(1, bodyLengths.length));
  const smallTotal = bodyLengths.reduce((sum, len) => (len <= equalShare ? sum + len : sum), 0);
  const largeCount = bodyLengths.filter((len) => len > equalShare).length;
  let budget = Math.max(
    128,
    largeCount > 0 ? Math.floor((available - smallTotal) / largeCount) : available,
  );
  let encoded = wrap(originalParts);

  for (let attempt = 0; attempt < 6 && encoded.length > size; attempt++) {
    let changed = false;
    const nextParts = originalParts.map((part) => {
      if (isJsonTextPart(part)) {
        const shortened = shortenStructuredResult(part.text, budget, marker);
        if (shortened === undefined || shortened === part.text) return { ...part };
        changed = true;
        return { ...part, text: shortened };
      }
      const serialized = JSON.stringify(part);
      if (serialized.length <= 128) return { ...part };
      const shortened = shortenStructuredResult(
        serialized,
        Math.min(budget, Math.max(128, Math.floor(size / 4))),
        marker,
      );
      if (shortened === undefined || shortened === serialized) return { ...part };
      try {
        const parsed = JSON.parse(shortened) as typeof part;
        if (!parsed || typeof parsed !== "object") return { ...part };
        changed = true;
        return parsed;
      } catch {
        return { ...part };
      }
    });
    if (structuredSource !== undefined) {
      const shortenedStructured = shortenStructuredResult(structuredSource, budget, marker);
      try {
        payload.structuredContent = JSON.parse(shortenedStructured ?? "");
        if (shortenedStructured !== structuredSource) changed = true;
      } catch {
        delete payload.structuredContent;
        changed = true;
      }
    }
    if (changed) payload.contextTruncated = true;
    const nextEncoded = wrap(nextParts);
    if (nextEncoded.length <= size) {
      encoded = nextEncoded;
      break;
    }
    if (!changed || nextEncoded === encoded) {
      encoded = nextEncoded;
      break;
    }
    encoded = nextEncoded;
    budget = Math.max(128, Math.floor(budget * (size / encoded.length)) - 1);
  }
  // Soft target may still be exceeded by protected ids. Keep the envelope on this path even when
  // nothing could shrink: the generic shortener would cut the JSON text and drop its ids.
  return encoded;
}

/**
 * A secret_request response cut before the model reads it keeps the start of its body, and
 * nextOffset points just past the kept text, so reading on with it skips nothing. Body offsets
 * count in the same text secret_request pages: a string body as is, any other as its JSON.
 */
function shortenSecretRequestResult(
  source: string,
  size: number,
  tool: { name?: string; arguments?: unknown },
): string | undefined {
  if (tool.name !== "secret_request") return;
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(source);
  } catch {
    return;
  }
  if (!result || typeof result !== "object" || !("body" in result)) return;
  const text = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
  const offset = Number.isSafeInteger(result.offset) ? (result.offset as number) : 0;
  const method = (tool.arguments as { method?: unknown } | undefined)?.method ?? "GET";
  // Reading on repeats the request, so the method decides, even for a cut last page.
  const readOn = method === "GET";
  const encode = (length: number) => {
    const body = sliceWellFormed(text, length);
    return JSON.stringify({
      ...result,
      body,
      offset,
      totalChars: result.totalChars ?? text.length,
      truncated: true,
      ...(readOn
        ? { nextOffset: offset + body.length, note: SECRET_PAGE_READ_ON_NOTE }
        : { note: SECRET_PAGE_GET_ONLY_NOTE }),
    });
  };
  if (!text || encode(0).length > size) return;
  let low = 0;
  let high = text.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encode(middle).length <= size) low = middle;
    else high = middle - 1;
  }
  return encode(low);
}

/**
 * Shorten evidence cheaply while keeping structured controls and original-history offsets.
 * Pass afterUse when the model already read the result on an earlier step.
 */
export function shortenToolResultText(
  source: string,
  size: number,
  tool: { name?: string; arguments?: unknown } = {},
  options: { afterUse?: boolean; recoveryNotice?: string; requireFit?: boolean } = {},
): string {
  // A tool loaded by find_tool runs through use_tool; its result is shortened as that tool's.
  if (tool.name === USE_TOOL) {
    const call = tool.arguments as { name?: unknown; arguments?: unknown } | undefined;
    if (typeof call?.name === "string")
      return shortenToolResultText(
        source,
        size,
        { name: call.name, arguments: call.arguments },
        options,
      );
  }
  if (tool.name === READ_TOOL_RESULT) {
    const page = shortenToolResultPage(source, size);
    if (page) return page;
  }
  const { recoveryNotice } = options;
  const lead = recoveryNotice ? `${recoveryNotice}\n` : "";
  const budget = recoveryNotice ? Math.max(128, size - lead.length) : size;
  const evidence = lead && source.startsWith(lead) ? source.slice(lead.length) : source;
  const afterUse = options.afterUse || source.includes(OMITTED_AFTER_USE);
  const page = afterUse ? undefined : shortenSecretRequestResult(evidence, budget, tool);
  if (page) return lead + page;
  const marker = recoveryNotice
    ? RECOVERABLE_TEXT_OMITTED
    : afterUse
      ? OMITTED_AFTER_USE
      : OMITTED_BEFORE_USE;
  const preview =
    shortenHistoryResult(evidence, budget, tool) ??
    shortenMcpEnvelope(evidence, budget, marker) ??
    shortenStructuredResult(evidence, budget, marker) ??
    shortenPlainText(
      evidence,
      budget,
      recoveryNotice || afterUse ? marker : OMITTED_TEXT_BEFORE_USE,
    );
  return recoveryNotice && options.requireFit && lead.length + preview.length > size
    ? recoveryNotice
    : lead + preview;
}

/** Keep the head and tail halves of plain text around an omission marker. */
export function shortenPlainText(
  source: string,
  size: number,
  marker = OMITTED_TEXT_BEFORE_USE,
): string {
  const half = Math.floor(size / 2);
  const tail = textBoundary(source, source.length - half);
  return `${truncatePlainText(source, half)}\n${marker}\n${source.slice(tail)}`;
}
interface Group {
  indexes: number[];
  tokens: number;
}
/** A tool request and all results form an indivisible group. User exchanges may contain several groups. */
function messageGroups(
  messages: readonly ContextMessage[],
  messageTokens: (message: ContextMessage) => number,
): Group[] {
  const groups: Group[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "toolResult") {
      const group = groups.at(-1);
      if (!group?.indexes.some((i) => messages[i]!.role === "assistant")) {
        throw new Error("Orphaned tool result in context");
      }
      const assistant = messages[group.indexes[0]!]!;
      const calls = Array.isArray(assistant.content)
        ? assistant.content.filter(
            (item) =>
              item && typeof item === "object" && "type" in item && item.type === "toolCall",
          )
        : [];
      if (!message.toolCallId || !calls.some((call) => call.id === message.toolCallId)) {
        throw new Error("Unmatched tool result in context");
      }
      if (
        group.indexes.some(
          (previous) =>
            messages[previous]!.role === "toolResult" &&
            messages[previous]!.toolCallId === message.toolCallId,
        )
      )
        throw new Error("Duplicate tool result in context");
      group.indexes.push(index);
      group.tokens += messageTokens(message);
    } else {
      groups.push({
        indexes: [index],
        tokens: messageTokens(message),
      });
    }
  }
  for (const group of groups) {
    if (messages[group.indexes[0]!]!.role !== "assistant") continue;
    const content = messages[group.indexes[0]!]!.content;
    if (!Array.isArray(content)) continue;
    for (const call of content) {
      if (
        call &&
        typeof call === "object" &&
        "type" in call &&
        call.type === "toolCall" &&
        !group.indexes.some((index) => messages[index]!.toolCallId === call.id)
      ) {
        throw new Error("Missing tool result in context");
      }
    }
  }
  return groups;
}
/** Cheap selection only. No clock event or strategy calls a model or creates a summary. */
export function selectContext<T extends ContextMessage>(
  messages: readonly T[],
  options: ContextSelectionOptions,
): {
  messages: T[];
  estimatedInputTokens: number;
  droppedMessages: number;
  truncatedToolResults: number;
  availableMessageTokens: number;
  estimation: "text-estimate";
} {
  const fixed = fixedTokens(options.budget);
  const available = Math.floor(options.budget.contextWindow - options.budget.outputReserve - fixed);
  const groups = messageGroups(
    messages,
    options.messageTokens ??
      ((message) => estimateMessageTokens(message, options.budget.imageTokens)),
  );
  // Pi can carry mandatory instructions and tool schemas in system messages.
  // A new conversation cannot make either representation fit a smaller model.
  const requiredFixed =
    fixed +
    groups
      .filter((group) => messages[group.indexes[0]!]!.role === "system")
      .reduce((total, group) => total + group.tokens, 0);
  const overflowError = (reason: ContextOverflowReason, protectedGroups: Iterable<Group>) => {
    let protectedTokens = 0;
    let protectedToolStepTokens = 0;
    let protectedToolResults = 0;
    let protectedHistoryResults = 0;
    for (const group of protectedGroups) {
      if (messages[group.indexes[0]!]!.role === "system") continue;
      protectedTokens += group.tokens;
      const results = group.indexes.filter((index) => messages[index]!.role === "toolResult");
      if (results.length) protectedToolStepTokens += group.tokens;
      protectedToolResults += results.length;
      protectedHistoryResults += results.filter((index) => {
        const name = messages[index]!.toolName;
        return name === "read_history" || name === "search_history";
      }).length;
    }
    return new ContextBudgetError({
      reason,
      contextWindow: options.budget.contextWindow,
      outputReserve: options.budget.outputReserve,
      fixedTokens: requiredFixed,
      protectedTokens,
      protectedToolStepTokens,
      protectedToolResults,
      protectedHistoryResults,
    });
  };
  if (requiredFixed > options.budget.contextWindow - options.budget.outputReserve) {
    throw overflowError("instructions_and_tools", []);
  }
  // A result followed by any assistant message has been read, with or without a later tool call.
  const latestAssistant = messages.findLastIndex((message) => message.role === "assistant");
  const protectedIndexes = new Set(options.protectedIndexes ?? []);
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") protectedIndexes.add(index);
  }
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  if (lastUser >= 0) protectedIndexes.add(lastUser);
  // Keep the unread tool step intact even when user messages follow its results.
  const latestContent = messages[latestAssistant]?.content;
  if (Array.isArray(latestContent) && latestContent.some((part) => part?.type === "toolCall"))
    protectedIndexes.add(latestAssistant);
  // Keep the final group intact. Earlier complete groups can be omitted.
  for (const index of groups.at(-1)?.indexes ?? []) protectedIndexes.add(index);
  for (const index of protectedIndexes) {
    if (!Number.isInteger(index) || index < 0 || index >= messages.length)
      throw new Error("Invalid protected context index");
  }
  const protectedGroupIndexes = new Set<number>();
  const selected = new Set<Group>();
  let used = 0;
  for (const group of groups) {
    if (group.indexes.some((index) => protectedIndexes.has(index))) {
      selected.add(group);
      for (const index of group.indexes) protectedGroupIndexes.add(index);
      used += group.tokens;
    }
  }
  if (used > available) {
    if (options.truncateToolResults !== false) {
      let keptVerbatimWhole = false;
      // Shorten long results first. Give up protected fields only when the step still cannot fit
      // and the bot can read those fields through the recovery reference.
      for (const { floor, requireFit } of [
        { floor: 256, requireFit: false },
        { floor: 0, requireFit: false },
        ...(options.toolResultRecoveryNotice ? [{ floor: 0, requireFit: true }] : []),
      ]) {
        let shortenedCount = 0;
        const shortened = messages.map((message, index) => {
          if (!protectedGroupIndexes.has(index) || message.role !== "toolResult") return message;
          const parts = Array.isArray(message.content) ? message.content : undefined;
          const images =
            parts?.filter((part) => part && typeof part === "object" && part.type === "image") ??
            [];
          const serialized = parts?.every(
            (part) =>
              part && typeof part === "object" && (part.type === "text" || part.type === "image"),
          )
            ? parts
                .filter((part) => part.type === "text" && typeof part.text === "string")
                .map((part) => part.text)
                .join("\n")
            : typeof message.content === "string"
              ? message.content
              : JSON.stringify(message.content);
          if (!serialized || serialized.length <= floor) return message;
          const group = groups.find((group) => group.indexes.includes(index));
          const assistant = group ? messages[group.indexes[0]!] : undefined;
          const nativeCall = Array.isArray(assistant?.content)
            ? assistant.content.find(
                (part) => part?.type === "toolCall" && part.id === message.toolCallId,
              )
            : undefined;
          const call = toolCallIdentity(nativeCall, message.toolName);
          if (
            isVerbatimToolResult(
              call.name,
              call.arguments,
              options.verbatimMcpServers,
              options.verbatimManagedResults,
            )
          ) {
            keptVerbatimWhole = true;
            return message;
          }
          const size = Math.max(
            128,
            Math.min(Math.floor(serialized.length / 2), Math.floor(available / 4)),
          );
          const text = shortenToolResultText(
            serialized,
            size,
            nativeCall ?? { name: message.toolName },
            {
              afterUse: index < latestAssistant,
              requireFit,
              recoveryNotice: message.toolCallId
                ? options.toolResultRecoveryNotice?.(message.toolCallId, serialized)
                : undefined,
            },
          );
          if (text.length >= serialized.length) return message;
          shortenedCount += 1;
          return { ...message, content: [{ type: "text", text }, ...images] } as T;
        });
        if (shortenedCount) {
          const retry = selectContext(shortened, options);
          return {
            ...retry,
            truncatedToolResults: Math.max(retry.truncatedToolResults, shortenedCount),
          };
        }
      }
      if (keptVerbatimWhole) {
        // Throws the generic error when shortening the kept results would not make it fit either.
        selectContext(messages, {
          ...options,
          verbatimMcpServers: undefined,
          verbatimManagedResults: undefined,
        });
        throw overflowError("whole_tool_result", selected);
      }
    }
    throw overflowError(available <= 0 ? "instructions_and_tools" : "protected_turn", selected);
  }
  const keepPrefix =
    options.strategy === "current" ||
    (options.strategy === "cache-aware" && options.cacheWarmth === "likely-warm");
  const exchangeLimit = keepPrefix
    ? Number.POSITIVE_INFINITY
    : Math.max(1, options.recentExchanges ?? 8);
  let exchanges = 0;
  // Active tool progress never counts against the earlier allowance, so the retained start
  // holds during a run.
  const currentStart = options.earlier?.before ?? 0;
  let earlierTokens = 0;
  // Retain a contiguous recent suffix. Skip no holes inside a retained tool group.
  let windowEnd = -1;
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index]!;
    if (
      group.indexes.some(
        (i) => messages[i]!.role === "user" && !options.notAnExchange?.(messages[i]!),
      )
    )
      exchanges += 1;
    if (selected.has(group)) continue;
    const earlier = group.indexes[0]! < currentStart;
    if (
      exchanges > exchangeLimit &&
      (!earlier || earlierTokens + group.tokens > (options.earlier?.tokens ?? 0))
    ) {
      windowEnd = index;
      break;
    }
    if (used + group.tokens > available) break;
    selected.add(group);
    used += group.tokens;
    if (earlier) earlierTokens += group.tokens;
  }
  // Moving the start with every exchange would rewrite the provider's cached prefix each time.
  const anchor = options.earlier?.anchor;
  const firstKept = groups.find(
    (group, index) =>
      index > windowEnd && selected.has(group) && messages[group.indexes[0]!]!.role !== "system",
  );
  if (anchor && windowEnd >= 0 && firstKept && !anchor(messages[firstKept.indexes[0]!]!)) {
    const extension: Group[] = [];
    let extra = 0;
    for (let index = windowEnd; index >= 0; index--) {
      const group = groups[index]!;
      if (selected.has(group)) continue;
      extra += group.tokens;
      if (extra > (options.earlier?.tokens ?? 0) || used + extra > available) break;
      extension.push(group);
      if (anchor(messages[group.indexes[0]!]!)) {
        for (const kept of extension) selected.add(kept);
        used += extra;
        break;
      }
    }
  }
  const opening = options.leadingUserTokens ?? 0;
  // Drop optional leading replies before asking the caller to reserve space for a synthetic
  // opener. If protected content still needs that opener, the caller can budget for it.
  for (const group of groups) {
    if (used + opening <= available) break;
    if (!selected.has(group)) continue;
    const index = group.indexes[0]!;
    const role = messages[index]!.role;
    if (role === "system") continue;
    if (role === "user" || protectedGroupIndexes.has(index)) break;
    selected.delete(group);
    used -= group.tokens;
  }
  const selectedIndexes = new Set([...selected].flatMap((group) => group.indexes));
  return {
    messages: messages.filter((_message, index) => selectedIndexes.has(index)),
    estimatedInputTokens: fixed + used,
    droppedMessages: messages.length - selectedIndexes.size,
    truncatedToolResults: 0,
    availableMessageTokens: available,
    estimation: "text-estimate" as const,
  };
}

export type { CacheRequest, ContextPrefixMessage } from "./context-cache-tracker.js";
export { ContextCacheTracker, providerContextPrefix } from "./context-cache-tracker.js";
