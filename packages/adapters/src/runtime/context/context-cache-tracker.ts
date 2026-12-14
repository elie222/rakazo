import { createHash } from "node:crypto";
import type { CacheCapabilities } from "@autobots/adapter-kit";

const MAX_PREFIX_LOOKBACK = 256;

export interface ContextPrefixMessage {
  role: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  sections?: Record<string, string | null>;
  toolsAdded?: unknown;
  toolsRemoved?: unknown;
}

export interface CacheRequest {
  /** Opaque server-side scope including provider account/routing identity. Never sent in prompts. */
  accountScope: string;
  connectionId: string;
  modelId: string;
  prefix: unknown;
  prefixTokens: number;
  capabilities?: CacheCapabilities;
  /** Tracker-clock request start, kept outside the provider payload and prefix identity. */
  startedAt?: number;
}

export function providerContextPrefix<T extends ContextPrefixMessage>(
  systemPrompt: string,
  tools: unknown,
  messages: readonly T[],
) {
  return {
    systemPrompt,
    tools,
    messages: messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
      ...(message.toolName ? { toolName: message.toolName } : {}),
      ...(message.sections ? { sections: message.sections } : {}),
      ...(message.toolsAdded ? { toolsAdded: message.toolsAdded } : {}),
      ...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved } : {}),
    })),
  };
}

interface CacheEntry {
  scope: string;
  at: number;
}

function hasMessagesArray(
  prefix: unknown,
): prefix is Record<string, unknown> & { messages: unknown[] } {
  return (
    prefix !== null &&
    typeof prefix === "object" &&
    "messages" in prefix &&
    Array.isArray((prefix as { messages?: unknown }).messages)
  );
}

function isPlainMessagesArray(messages: unknown[]): boolean {
  return (
    Object.getPrototypeOf(messages) === Array.prototype &&
    Object.getOwnPropertyDescriptor(messages, "constructor") === undefined &&
    Object.getOwnPropertyDescriptor(messages, "slice") === undefined &&
    Object.getOwnPropertyDescriptor(messages, "toJSON") === undefined &&
    messages.constructor === Array &&
    messages.slice === Array.prototype.slice &&
    typeof (messages as { toJSON?: unknown }).toJSON !== "function"
  );
}

function serializeArrayElement(messages: readonly unknown[], index: number): string {
  const key = String(index);
  const wrapped = JSON.stringify({ [key]: messages[index] });
  if (wrapped === "{}") return "null";
  return wrapped.slice(key.length + 4, -1);
}

function splitMessagesObject(source: Record<string, unknown>): {
  before: string;
  after: string;
} {
  const beforeObj: Record<string, unknown> = {};
  const afterObj: Record<string, unknown> = {};
  let seenMessages = false;
  for (const key of Object.keys(source)) {
    if (key === "messages") {
      seenMessages = true;
      continue;
    }
    Object.defineProperty(seenMessages ? afterObj : beforeObj, key, {
      value: source[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const beforeInner = JSON.stringify(beforeObj).slice(1, -1);
  const afterInner = JSON.stringify(afterObj).slice(1, -1);
  return {
    before: `{${beforeInner ? `${beforeInner},` : ""}"messages":[`,
    after: `]${afterInner ? `,${afterInner}` : ""}}`,
  };
}

/** Bounded in-memory metadata only. Store hashes, never instruction text or credentials. */
export class ContextCacheTracker {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly scopeCounts = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 256,
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1)
      throw new Error("Invalid cache metadata limit");
  }

  private headerTuple(request: CacheRequest): string {
    return JSON.stringify([
      request.accountScope,
      request.connectionId,
      request.modelId,
      request.capabilities?.retentionMode,
    ]);
  }

  private scopeKey(headerTuple: string): string {
    return createHash("sha256").update(headerTuple).digest("hex");
  }

  private keyFromHeader(headerTuple: string, prefix: unknown): string {
    const encodedPrefix = JSON.stringify(prefix) ?? "null";
    return createHash("sha256")
      .update(`${headerTuple.slice(0, -1)},${encodedPrefix}]`)
      .digest("hex");
  }

  private matchStreamedPrefixes(
    headerTuple: string,
    spread: Record<string, unknown>,
    messages: readonly unknown[],
    minCount: number,
    maxCount: number,
  ): CacheEntry | undefined {
    // Feed each serialized message into a single running SHA-256 context and clone
    // the digest state only within the lookback window so keys match JSON.stringify
    // byte-for-byte while staying linear in messages.length.
    const { before, after } = splitMessagesObject(spread);
    const outerPrefix = `${headerTuple.slice(0, -1)},${before}`;
    const outerSuffix = `${after}]`;
    const hash = createHash("sha256").update(outerPrefix);
    let matched =
      minCount === 0 ? this.entries.get(hash.copy().update(outerSuffix).digest("hex")) : undefined;
    for (let index = 0; index < maxCount; index++) {
      if (index > 0) hash.update(",");
      hash.update(serializeArrayElement(messages, index));
      const count = index + 1;
      if (count >= minCount) {
        const digestHash = count === maxCount ? hash : hash.copy();
        const entry = this.entries.get(digestHash.update(outerSuffix).digest("hex"));
        if (entry) matched = entry;
      }
    }
    return matched;
  }

  private matchingEntry(request: CacheRequest): CacheEntry | undefined {
    if (this.entries.size === 0) return;
    const headerTuple = this.headerTuple(request);
    if (!this.scopeCounts.has(this.scopeKey(headerTuple))) return;
    const direct = this.entries.get(this.keyFromHeader(headerTuple, request.prefix));
    if (direct) return direct;
    const prefix = request.prefix;
    if (!hasMessagesArray(prefix)) return;
    const messages = prefix.messages;
    if (messages.length === 0) return;
    const minCount = Math.max(0, messages.length - MAX_PREFIX_LOOKBACK);
    const spread: Record<string, unknown> = { ...prefix, messages: [] };
    if (
      typeof (spread as { toJSON?: unknown }).toJSON !== "function" &&
      isPlainMessagesArray(messages)
    ) {
      return this.matchStreamedPrefixes(
        headerTuple,
        spread,
        messages,
        minCount,
        messages.length - 1,
      );
    }
    for (let count = messages.length - 1; count >= minCount; count--) {
      const candidate = { ...prefix, messages: messages.slice(0, count) };
      const entry = this.entries.get(this.keyFromHeader(headerTuple, candidate));
      if (entry) return entry;
    }
    return;
  }

  predict(request: CacheRequest): "likely-warm" | "likely-cold" | "unknown" {
    if (request.capabilities?.retentionMode === "none") return "likely-cold";
    const retention = request.capabilities?.retentionMs;
    if (!retention || retention <= 0 || !Number.isFinite(retention)) return "unknown";
    if (request.prefixTokens < (request.capabilities?.minimumTokens ?? 0)) return "likely-cold";
    const entry = this.matchingEntry(request);
    if (!entry) return "likely-cold";
    return this.now() - entry.at < retention ? "likely-warm" : "likely-cold";
  }

  stamp(request: CacheRequest): CacheRequest {
    return { ...request, startedAt: this.now() };
  }

  /** Record actual matching requests, including background calls. Cache reads confirm, zero disproves reuse. */
  record(request: CacheRequest, observedCacheReadTokens?: number | null) {
    const headerTuple = this.headerTuple(request);
    const scope = this.scopeKey(headerTuple);
    const key = this.keyFromHeader(headerTuple, request.prefix);
    const startedAt = request.startedAt;
    const at = typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : this.now();
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.entries.set(key, { scope, at: Math.max(previous.at, at) });
    } else {
      this.entries.set(key, { scope, at });
      this.scopeCounts.set(scope, (this.scopeCounts.get(scope) ?? 0) + 1);
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.entries().next().value;
        if (!oldest) break;
        const [oldestKey, oldestEntry] = oldest;
        this.entries.delete(oldestKey);
        const remaining = (this.scopeCounts.get(oldestEntry.scope) ?? 0) - 1;
        if (remaining > 0) this.scopeCounts.set(oldestEntry.scope, remaining);
        else this.scopeCounts.delete(oldestEntry.scope);
      }
    }
    return { observedReuse: observedCacheReadTokens == null ? null : observedCacheReadTokens > 0 };
  }
}
