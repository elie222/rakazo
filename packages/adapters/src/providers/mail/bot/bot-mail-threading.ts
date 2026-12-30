import type { Prisma, PrismaClient } from "@rakazo/db";

const THREAD_TAG_PREFIX = "t.";
const SAFE_TAG_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_LOCAL_PART_OCTETS = 64;

/** Effective thread id for a BotEmailMessage row (Release A nullable threadId fallback). */
export function effectiveThreadId(row: { id: string; threadId?: string | null }): string {
  return row.threadId ?? row.id;
}

/** Generate a deterministic RFC 5322 Message-ID for an outbound bot email row. */
export function makeOutboundMessageId(rowId: string, domain: string): string {
  const cleanDomain = domain.trim().toLowerCase();
  return `<${rowId}@${cleanDomain}>`;
}

/**
 * Whether outbound bot mail includes the `+t.<threadId>` tag on Reply-To.
 * On by default; set `BOT_MAIL_REPLY_TO_THREAD_TAG=false` (or `0`) to keep Reply-To identical to From.
 */
export function botMailUsesThreadTag(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.BOT_MAIL_REPLY_TO_THREAD_TAG?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}

/** Build a Reply-To address, optionally carrying a plus-tagged thread id fallback. */
export function makeReplyToAddress(
  botName: string,
  threadId: string,
  domain: string,
  options?: { includeThreadTag?: boolean },
): string {
  const cleanDomain = domain.trim().toLowerCase();
  const cleanName = botName.trim().toLowerCase();
  if (options?.includeThreadTag !== false && SAFE_TAG_RE.test(threadId)) {
    const taggedLocal = `${cleanName}+${THREAD_TAG_PREFIX}${threadId}`;
    if (Buffer.byteLength(taggedLocal, "utf8") <= MAX_LOCAL_PART_OCTETS) {
      return `${taggedLocal}@${cleanDomain}`;
    }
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

type ThreadMatchCandidate = {
  id: string;
  threadId: string | null;
  messageId: string | null;
  receivedAt: Date;
};

/**
 * Pick the single best-matching existing thread without merging unrelated threads.
 * Prefers the most recent matching reference (In-Reply-To sits at the end of `references`),
 * falling back to the earliest matching row (e.g. out-of-order arrival).
 */
export function pickBestMatchingThread(
  matches: ReadonlyArray<ThreadMatchCandidate>,
  references: readonly string[],
): string | null {
  if (matches.length === 0) return null;

  const byMessageId = new Map<string, ThreadMatchCandidate>();
  for (const row of matches) {
    if (!row.messageId) continue;
    const existing = byMessageId.get(row.messageId);
    if (!existing || row.receivedAt < existing.receivedAt) {
      byMessageId.set(row.messageId, row);
    }
  }

  for (let i = references.length - 1; i >= 0; i -= 1) {
    const matched = byMessageId.get(references[i]!);
    if (matched) return effectiveThreadId(matched);
  }

  let earliest = matches[0]!;
  for (const row of matches) {
    if (row.receivedAt < earliest.receivedAt) earliest = row;
  }
  return effectiveThreadId(earliest);
}

/**
 * Resolve the single best-matching existing thread for an inbound message without merging
 * unrelated existing threads on untrusted headers:
 * 1. Plus-tagged Reply-To / recipient / To / Cc (`bot+t.<threadId>@domain`)
 * 2. In-Reply-To / most recent matching References `messageId`
 * 3. Out-of-order arrival: existing row whose `references` contain this message's `messageId`
 */
export async function resolveInboundThread(
  prisma: Pick<PrismaClient | Prisma.TransactionClient, "botEmailMessage">,
  input: {
    botId: string;
    messageId: string | null;
    references: string[];
    recipient?: string;
    to?: string[];
    cc?: string[];
    domain?: string;
  },
): Promise<string | null> {
  if (input.domain) {
    const candidates = [
      ...(input.recipient ? [input.recipient] : []),
      ...(input.to ?? []),
      ...(input.cc ?? []),
    ];
    const taggedIds: string[] = [];
    const seen = new Set<string>();
    for (const addr of candidates) {
      const tagged = extractThreadTagFromAddress(addr, input.domain);
      if (!tagged || seen.has(tagged)) continue;
      seen.add(tagged);
      taggedIds.push(tagged);
      if (taggedIds.length >= 16) break;
    }
    // Several rows can match one tag. Check in address order so a busy CC
    // thread cannot crowd out the recipient's thread.
    for (const tag of taggedIds) {
      const match = await prisma.botEmailMessage.findFirst({
        where: { botId: input.botId, OR: [{ threadId: tag }, { id: tag }] },
        select: { id: true, threadId: true },
      });
      if (match) return effectiveThreadId(match);
    }
  }

  const refIds = [...new Set(input.references.filter(Boolean))].slice(-32);
  const conditions: Array<Record<string, unknown>> = [];
  if (refIds.length > 0) {
    conditions.push({ messageId: { in: refIds } });
  }
  if (input.messageId) {
    conditions.push({ references: { has: input.messageId } });
  }
  if (conditions.length === 0) return null;

  const matches = await prisma.botEmailMessage.findMany({
    where: {
      botId: input.botId,
      OR: conditions,
    },
    select: { id: true, threadId: true, messageId: true, receivedAt: true },
    orderBy: { receivedAt: "desc" },
    take: 64,
  });

  return pickBestMatchingThread(matches, refIds);
}
