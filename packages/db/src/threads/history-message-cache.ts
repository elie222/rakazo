import type { Prisma, PrismaClient } from "../database/client.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";

const MAX_CACHED_MESSAGES = 4_000;
const MAX_CACHED_BYTES = 48 * 1024 * 1024;
const MAX_CACHED_RUN_OWNERS = 8_000;
const ENTRY_OVERHEAD_BYTES = 512;

export interface CachedHistoryMessage {
  id: string;
  threadId: string;
  seq: number;
  role: string;
  botId: string | null;
  runId: string | null;
  blocks: Prisma.JsonValue;
  authorUserId: string | null;
  createdAt: Date;
  replyToMessageId: string | null;
  replyQuote: string | null;
  replyQuotes: Prisma.JsonValue | null;
  replyTo: {
    id: string;
    threadId: string;
    role: string;
    botId: string | null;
    blocks: Prisma.JsonValue;
  } | null;
  clientNonce: string | null;
  steeringMessages: Array<{ id: string }>;
  toolHistory: string | null;
}

interface CacheEntry<T> {
  value: T;
  bytes: number;
}

function estimatePayloadBytes(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.length * 2;
  try {
    return JSON.stringify(value).length * 2;
  } catch {
    return 1024;
  }
}

function estimateMessageBytes(row: CachedHistoryMessage): number {
  return (
    ENTRY_OVERHEAD_BYTES +
    (row.toolHistory ? row.toolHistory.length * 2 : 0) +
    estimatePayloadBytes(row.blocks) +
    (row.replyTo ? estimatePayloadBytes(row.replyTo.blocks) : 0) +
    (row.replyQuote ? row.replyQuote.length * 2 : 0) +
    (row.replyQuotes ? estimatePayloadBytes(row.replyQuotes) : 0)
  );
}

/**
 * Bounded, in-process LRU cache for decrypted thread history rows and immutable run owners.
 * Entries are keyed by `(threadId, id, xmin, replyXmin, includeToolHistory)` so any Postgres
 * UPDATE to the message or its reply target invalidates the entry automatically. Plaintext never
 * leaves process memory.
 */
export class HistoryMessageLru {
  private readonly messages = new Map<string, CacheEntry<CachedHistoryMessage>>();
  private readonly runOwners = new Map<string, string>();
  private totalBytes = 0;

  constructor(
    private readonly maxMessages = MAX_CACHED_MESSAGES,
    private readonly maxBytes = MAX_CACHED_BYTES,
    private readonly maxRunOwners = MAX_CACHED_RUN_OWNERS,
  ) {}

  getMessage(
    threadId: string,
    id: string,
    ver: string,
    replyVer: string | null,
    includeToolHistory: boolean,
  ): CachedHistoryMessage | undefined {
    const exactKey = messageKey(threadId, id, ver, replyVer, includeToolHistory);
    const exact = this.touchMessage(exactKey);
    if (exact) return { ...exact, steeringMessages: [] };
    if (!includeToolHistory) {
      const full = this.touchMessage(messageKey(threadId, id, ver, replyVer, true));
      if (full) return { ...full, toolHistory: null, steeringMessages: [] };
    }
    return undefined;
  }

  setMessage(
    threadId: string,
    ver: string,
    replyVer: string | null,
    includeToolHistory: boolean,
    row: CachedHistoryMessage,
  ): void {
    const bytes = estimateMessageBytes(row);
    if (bytes > this.maxBytes) return;
    const key = messageKey(threadId, row.id, ver, replyVer, includeToolHistory);
    const existing = this.messages.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.messages.delete(key);
    }
    this.messages.set(key, { value: { ...row, steeringMessages: [] }, bytes });
    this.totalBytes += bytes;
    while (this.messages.size > this.maxMessages || this.totalBytes > this.maxBytes) {
      const oldestKey = this.messages.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.messages.get(oldestKey);
      this.messages.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
    }
  }

  getRunOwner(runId: string): string | undefined {
    const owner = this.runOwners.get(runId);
    if (owner === undefined) return undefined;
    this.runOwners.delete(runId);
    this.runOwners.set(runId, owner);
    return owner;
  }

  setRunOwner(runId: string, userId: string): void {
    if (this.runOwners.has(runId)) this.runOwners.delete(runId);
    this.runOwners.set(runId, userId);
    while (this.runOwners.size > this.maxRunOwners) {
      const oldestKey = this.runOwners.keys().next().value;
      if (oldestKey === undefined) break;
      this.runOwners.delete(oldestKey);
    }
  }

  private touchMessage(key: string): CachedHistoryMessage | undefined {
    const entry = this.messages.get(key);
    if (!entry) return undefined;
    this.messages.delete(key);
    this.messages.set(key, entry);
    return entry.value;
  }
}

function messageKey(
  threadId: string,
  id: string,
  ver: string,
  replyVer: string | null,
  includeToolHistory: boolean,
): string {
  return `${threadId}:${id}:${ver}:${replyVer ?? ""}:${includeToolHistory ? 1 : 0}`;
}

const cachesByKeyRing = new WeakMap<object, HistoryMessageLru>();

/**
 * Returns the process-local history cache for a root Prisma client backed by a content key ring.
 * Returns `undefined` for transaction clients and unit-test mocks without a key ring.
 */
export function historyMessageCacheFor(prisma: unknown): HistoryMessageLru | undefined {
  if (!prisma || typeof (prisma as { $transaction?: unknown }).$transaction !== "function") {
    return undefined;
  }
  const encryption = contentEncryptionOf(prisma);
  if (!encryption) return undefined;
  let cache = cachesByKeyRing.get(encryption.ring);
  if (!cache) {
    cache = new HistoryMessageLru();
    cachesByKeyRing.set(encryption.ring, cache);
  }
  return cache;
}

/**
 * Keeps a reply's tool history only for runs of the same bot started by the same person: in a
 * shared space another member's run of the bot sees the reply as everyone does, never what its
 * tools read (an owner's inbox, say).
 */
export async function withOwnToolHistory<
  M extends { runId: string | null; botId: string | null; toolHistory: string | null },
>(
  prisma: PrismaClient,
  run: { botId: string; userId: string },
  messages: M[],
  preloadedRunOwners?: ReadonlyMap<string, string | null>,
): Promise<M[]> {
  const runIds = [...new Set(messages.flatMap((m) => (m.toolHistory && m.runId ? [m.runId] : [])))];
  if (!runIds.length) return messages;
  const cache = historyMessageCacheFor(prisma);
  const owners = new Map<string, string>();
  const missedRunIds: string[] = [];
  for (const runId of runIds) {
    if (preloadedRunOwners?.has(runId)) {
      const preloaded = preloadedRunOwners.get(runId);
      if (preloaded != null) owners.set(runId, preloaded);
      continue;
    }
    const cachedOwner = cache?.getRunOwner(runId);
    if (cachedOwner !== undefined) owners.set(runId, cachedOwner);
    else missedRunIds.push(runId);
  }
  if (missedRunIds.length > 0) {
    for (const row of await prisma.run.findMany({
      where: { id: { in: missedRunIds } },
      select: { id: true, userId: true },
    })) {
      owners.set(row.id, row.userId);
      cache?.setRunOwner(row.id, row.userId);
    }
  }
  return messages.map((m) =>
    m.toolHistory && !(m.botId === run.botId && m.runId && owners.get(m.runId) === run.userId)
      ? { ...m, toolHistory: null }
      : m,
  );
}
