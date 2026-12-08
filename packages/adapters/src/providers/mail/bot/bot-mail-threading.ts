import type { PrismaClient } from "@rakazo/db";

const THREAD_TAG_PREFIX = "t.";
const SAFE_TAG_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Effective thread id for a BotEmailMessage row (Release A nullable threadId fallback). */
export function effectiveThreadId(row: { id: string; threadId?: string | null }): string {
  return row.threadId ?? row.id;
}

/** Generate a deterministic RFC 5322 Message-ID for an outbound bot email row. */
export function makeOutboundMessageId(rowId: string, domain: string): string {
  const cleanDomain = domain.trim().toLowerCase();
  return `<${rowId}@${cleanDomain}>`;
}

/** Build a plus-tagged Reply-To address carrying the thread id as a threading fallback. */
export function makeReplyToAddress(botName: string, threadId: string, domain: string): string {
  const cleanDomain = domain.trim().toLowerCase();
  const cleanName = botName.trim().toLowerCase();
  if (SAFE_TAG_RE.test(threadId)) {
    return `${cleanName}+${THREAD_TAG_PREFIX}${threadId}@${cleanDomain}`;
  }
  return `${cleanName}@${cleanDomain}`;
}

/** Extract a thread id from a plus-tagged address like `bot+t.<threadId>@domain`. */
export function extractThreadTagFromAddress(address: string, domain: string): string | null {
  const at = address.lastIndexOf("@");
  if (at <= 0) return null;
  if (
    address
      .slice(at + 1)
      .trim()
      .toLowerCase() !== domain.trim().toLowerCase()
  ) {
    return null;
  }
  const local = address.slice(0, at).trim();
  // An unencoded "+" in ?to= can arrive as a space.
  const sepIndex = local.search(/[+ ]/);
  if (sepIndex < 0) return null;
  const tag = local.slice(sepIndex + 1);
  if (!tag.startsWith(THREAD_TAG_PREFIX)) return null;
  const threadId = tag.slice(THREAD_TAG_PREFIX.length);
  return SAFE_TAG_RE.test(threadId) ? threadId : null;
}

type ThreadResolutionResult = {
  /** Existing canonical threadId to join, or null if this message starts its own thread. */
  threadId: string | null;
  /** Other existing threadIds that should be merged into `threadId` (out-of-order arrival). */
  mergeThreadIds: string[];
};

/**
 * Pure thread resolution from candidate matches found in the database.
 * Picks the earliest-received thread as canonical and lists any other matched threads to merge.
 */
export function pickCanonicalThread(
  matches: ReadonlyArray<{ id: string; threadId: string | null; receivedAt: Date }>,
): ThreadResolutionResult {
  if (matches.length === 0) return { threadId: null, mergeThreadIds: [] };
  const byThread = new Map<string, Date>();
  for (const row of matches) {
    const tid = effectiveThreadId(row);
    const existing = byThread.get(tid);
    if (!existing || row.receivedAt < existing) {
      byThread.set(tid, row.receivedAt);
    }
  }
  const ordered = [...byThread.entries()].sort((a, b) => a[1].getTime() - b[1].getTime());
  const canonical = ordered[0]![0];
  const mergeThreadIds = ordered.slice(1).map(([tid]) => tid);
  return { threadId: canonical, mergeThreadIds };
}

/**
 * Resolve the thread for an inbound message using:
 * 1. References / In-Reply-To matching existing `messageId` rows for this bot
 * 2. Out-of-order arrival: existing rows whose `references` contain this message's `messageId`
 * 3. Plus-tagged replyTo fallback (`bot+t.<threadId>@domain`)
 */
export async function resolveInboundThread(
  prisma: PrismaClient,
  input: {
    botId: string;
    messageId: string | null;
    references: string[];
    recipient?: string;
    to?: string[];
    cc?: string[];
    domain?: string;
  },
): Promise<ThreadResolutionResult> {
  const refIds = [...new Set(input.references.filter(Boolean))];
  const conditions: Array<Record<string, unknown>> = [];
  if (refIds.length > 0) {
    conditions.push({ messageId: { in: refIds } });
  }
  if (input.messageId) {
    conditions.push({ references: { has: input.messageId } });
  }

  let matches: Array<{ id: string; threadId: string | null; receivedAt: Date }> = [];
  if (conditions.length > 0) {
    matches = await prisma.botEmailMessage.findMany({
      where: {
        botId: input.botId,
        OR: conditions,
      },
      select: { id: true, threadId: true, receivedAt: true },
    });
  }

  if (matches.length > 0) {
    return pickCanonicalThread(matches);
  }

  // Fallback: check plus-tagged recipient / To / Cc addresses for `+t.<threadId>`.
  if (input.domain) {
    const candidates = [
      ...(input.recipient ? [input.recipient] : []),
      ...(input.to ?? []),
      ...(input.cc ?? []),
    ];
    for (const addr of candidates) {
      const tagged = extractThreadTagFromAddress(addr, input.domain);
      if (!tagged) continue;
      const existing = await prisma.botEmailMessage.findFirst({
        where: {
          botId: input.botId,
          OR: [{ threadId: tagged }, { id: tagged }],
        },
        select: { id: true, threadId: true, receivedAt: true },
      });
      if (existing) {
        return { threadId: effectiveThreadId(existing), mergeThreadIds: [] };
      }
    }
  }

  return { threadId: null, mergeThreadIds: [] };
}

/** Merge secondary threadIds into the canonical threadId (e.g. after out-of-order arrival). */
export async function mergeBotEmailThreads(
  prisma: PrismaClient,
  botId: string,
  canonicalThreadId: string,
  mergeThreadIds: readonly string[],
): Promise<void> {
  if (mergeThreadIds.length === 0) return;
  await prisma.botEmailMessage.updateMany({
    where: {
      botId,
      OR: [{ threadId: { in: [...mergeThreadIds] } }, { id: { in: [...mergeThreadIds] } }],
    },
    data: { threadId: canonicalThreadId },
  });
}
