import type { Actor, MessageBlock, SearchHit } from "@rakazo/contracts";
import { GROUP_MEMBER_MIN, SEARCH_HITS_MAX } from "@rakazo/contracts";
import {
  artifactTypeLabel,
  displayName,
  escapeJsonSearchWildcards,
  escapeSearchWildcards,
  extractLinksFromText,
  formatFileSize,
  matchesSearchQuery,
  snippetAroundMatch,
  visibleTranscriptBlock,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  contentEncryptionOf,
  INDEXED_MESSAGE,
  isSpaceOwner,
  LISTED_ARTIFACT,
  memberVisibleWhere,
  Prisma,
  routineActorVisibleWhere,
  storedMessageBlocks,
  UNINDEXED_MESSAGE,
  visibleBotSql,
  visibleBotWhere,
} from "@rakazo/db";

const SEARCH_LIMIT = 25;
/** Cap name matches so content hits (messages/files/links/routines) keep most of the budget. */
const CONVERSATION_HIT_LIMIT = 5;
/** Recent encrypted messages scanned when no query term is long enough to be indexed. */
const UNINDEXED_SCAN_LIMIT = 200;
/** Block fields that hold kinds, ids and codes a person never sees; a receipt does show its id. */
const HIDDEN_FIELD =
  /^(kind|type|mimeType|detailFormat|input|role|id|publicKey|sealedValues)$|Ids?$/;
const SHOWN_FIELD = "reportId";
/** A message's visible strings, so that no field name or kind fills the candidate pages. */
const SHOWN_STRINGS = `$.** ? (@.type() == "object").keyvalue() ? (@.key == "${SHOWN_FIELD}" || !(@.key like_regex "${HIDDEN_FIELD.source}")).value[*] ? (@.type() == "string")`;

/**
 * A delivery is the bot's prompt, hidden in chat, so it is never a result. Filtered before
 * paging so deliveries can't fill the candidate pages; `kind` stays plaintext when encrypted.
 */
const NOT_DELIVERY = Prisma.sql`NOT (m.blocks @> ${JSON.stringify([{ kind: "delivery" }])}::jsonb)`;

function fileSnippet({ mimeType, size }: { mimeType: string; size: number }): string {
  return [artifactTypeLabel(mimeType), formatFileSize(size)].filter(Boolean).join(" · ");
}

interface MessageMatch {
  sql: Prisma.Sql;
  pairs?: Prisma.Sql;
  limit: number;
  pages: number;
}

async function messageMatch(
  prisma: PrismaClient,
  spaceId: string,
  query: string,
  limit: number,
): Promise<MessageMatch> {
  const plaintext = Prisma.sql`(m.blocks::text ILIKE ${`%${escapeJsonSearchWildcards(query)}%`}
    AND EXISTS (
      SELECT 1 FROM jsonb_path_query(m.blocks, ${SHOWN_STRINGS}::jsonpath) AS shown(value)
      WHERE shown.value #>> '{}' ILIKE ${`%${escapeSearchWildcards(query)}%`}))`;
  const encryption = contentEncryptionOf(prisma);
  if (!encryption) return { sql: plaintext, limit, pages: 1 };
  const [prefixTokens, pairTokens] = await Promise.all([
    encryption.messageSearchTokens(spaceId, query, "prefix"),
    encryption.messageSearchTokens(spaceId, query, "han-pair"),
  ]);
  // No keys: nothing in the space was ever encrypted (encryption off from the start).
  if (!prefixTokens.length) return { sql: plaintext, limit, pages: 1 };
  const indexed = (sets: number[][]) =>
    sets
      .filter((tokens) => tokens.length)
      .map((tokens) => Prisma.sql`m."searchTokens" @> ${tokens}::int[]`);
  const prefixes = indexed(prefixTokens);
  const pairs = indexed(pairTokens);
  if (!prefixes.length && !pairs.length)
    return {
      sql: Prisma.sql`(${INDEXED_MESSAGE} OR ${plaintext})`,
      limit: UNINDEXED_SCAN_LIMIT,
      pages: 1,
    };
  return {
    sql: Prisma.sql`(${Prisma.join([...prefixes, Prisma.sql`(${UNINDEXED_MESSAGE} AND ${plaintext})`], " OR ")})`,
    pairs: pairs.length ? Prisma.sql`(${Prisma.join(pairs, " OR ")})` : undefined,
    limit: SEARCH_LIMIT * 4,
    // Candidates can share the query's tokens without containing the phrase.
    pages: 5,
  };
}

interface MessageScope {
  destination: Prisma.Sql;
  from: Prisma.Sql;
}

interface SearchMessage {
  id: string;
  threadId: string;
  seq: number;
  blocks: Prisma.JsonValue;
  botId?: string;
  botName?: string;
  groupId?: string;
  groupName?: string;
}

async function* messagePages(
  prisma: PrismaClient,
  match: MessageMatch,
  scope: MessageScope,
  signal?: AbortSignal,
) {
  const select = Prisma.sql`SELECT m.id, m."threadId", m.seq, m.blocks, ${scope.destination}`;
  const order = Prisma.sql`ORDER BY m."createdAt" DESC, m.id DESC`;
  const encryption = contentEncryptionOf(prisma);
  const open = async (rows: SearchMessage[]) =>
    (await encryption?.openRows("Message", rows)) ?? rows;
  if (!match.pairs) {
    for (let page = 0; page < match.pages; page++) {
      signal?.throwIfAborted();
      const rows = await prisma.$queryRaw<SearchMessage[]>(Prisma.sql`
        ${select} ${scope.from} AND ${match.sql} ${order}
        LIMIT ${match.limit} OFFSET ${page * match.limit}`);
      signal?.throwIfAborted();
      yield await open(rows);
      if (rows.length < match.limit) break;
    }
    return;
  }

  // Limit both predicates independently, then deduplicate the selected IDs.
  // A match can be outside the prefix window and inside the pair window.
  signal?.throwIfAborted();
  const budget = match.limit * match.pages;
  const window = (predicate: Prisma.Sql) => Prisma.sql`
    (SELECT m.id, m."createdAt" ${scope.from} AND ${predicate} ${order} LIMIT ${budget})`;
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM (${window(match.sql)} UNION ${window(match.pairs)}) candidates
    ORDER BY "createdAt" DESC, id DESC`);
  for (let offset = 0; offset < candidates.length; offset += match.limit) {
    signal?.throwIfAborted();
    const ids = candidates.slice(offset, offset + match.limit).map(({ id }) => id);
    const rows = await prisma.$queryRaw<SearchMessage[]>(Prisma.sql`
      ${select} ${scope.from} AND m.id = ANY(${ids}::text[])
      ORDER BY array_position(${ids}::text[], m.id)`);
    signal?.throwIfAborted();
    yield await open(rows);
  }
}

async function findArtifactMessages(
  prisma: PrismaClient,
  actor: Actor,
  artifacts: Array<{ id: string; targetId: string }>,
  target: "bot" | "group",
): Promise<Map<string, { id: string; seq: number }>> {
  if (artifacts.length === 0) return new Map();
  const targetColumn =
    target === "bot" ? Prisma.sql`COALESCE(t."botId", t."memberBotId")` : Prisma.sql`t."groupId"`;
  // The chat a bot hit opens is the one its mode shows the member, so the message must be there.
  const shownChat =
    target === "bot"
      ? Prisma.sql`EXISTS (
          SELECT 1 FROM bots b WHERE b.id = candidate."targetId"
            AND ((t."botId" IS NOT NULL AND b."conversationMode" = 'shared')
              OR (t."memberUserId" = ${actor.userId} AND b."conversationMode" = 'private')))`
      : Prisma.sql`t."memberUserId" IS NULL`;
  const candidates = Prisma.join(
    artifacts.map(({ id, targetId }) => Prisma.sql`(${id}, ${targetId})`),
  );
  const rows = await prisma.$queryRaw<Array<{ artifactId: string; id: string; seq: number }>>(
    Prisma.sql`
      SELECT candidate."artifactId", message.id, message.seq
      FROM (VALUES ${candidates}) AS candidate("artifactId", "targetId")
      CROSS JOIN LATERAL (
        SELECT m.id, m.seq
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        WHERE t."spaceId" = ${actor.spaceId}
          AND ${targetColumn} = candidate."targetId"
          AND ${shownChat}
          AND m.blocks::text ILIKE ('%' || candidate."artifactId" || '%')
        ORDER BY m."createdAt" DESC
        LIMIT 1
      ) message
    `,
  );
  return new Map(rows.map(({ artifactId, id, seq }) => [artifactId, { id, seq }]));
}

export async function querySpaceSearch(
  prisma: PrismaClient,
  actor: Actor,
  q: string,
  signal?: AbortSignal,
  filter: { kind?: SearchHit["kind"]; botId?: string; groupId?: string } = {},
): Promise<SearchHit[]> {
  const { botId, groupId } = filter;
  const inChat = Boolean(botId || groupId);
  const kind = inChat ? "message" : filter.kind;
  const wants = (candidate: SearchHit["kind"]) => !kind || kind === candidate;
  const limit = kind ? SEARCH_HITS_MAX : SEARCH_LIMIT;
  const nameLimit = kind ? SEARCH_LIMIT : CONVERSATION_HIT_LIMIT;
  const query = q.trim();
  // Postgres stores no NUL byte in text or jsonb, so a query containing one matches nothing.
  if (!query || query.includes("\u0000")) return [];
  // The database side has to match the text the user typed, the way
  // `matchesSearchQuery` does in memory: a `%` or `_` would otherwise widen
  // the match, and a `\` would swallow the character after it.
  const likeQuery = escapeSearchWildcards(query);

  const conversationHits: SearchHit[] = [];
  const contentHits: SearchHit[] = [];
  const seen = new Set<string>();

  function pushInto(bucket: SearchHit[], hit: SearchHit, bucketLimit: number) {
    const key = [
      hit.kind,
      hit.botId ?? "",
      hit.groupId ?? "",
      hit.messageId ?? "",
      hit.artifactId ?? "",
      hit.routineId ?? "",
      hit.url ?? "",
    ].join(":");
    if (seen.has(key) || bucket.length >= bucketLimit) return;
    seen.add(key);
    bucket.push(hit);
  }

  signal?.throwIfAborted();
  const needsBots =
    !groupId &&
    (wants("conversation") ||
      wants("file") ||
      wants("routine") ||
      wants("message") ||
      wants("link"));
  const spaceOwner =
    needsBots && typeof prisma.spaceMember?.findUnique === "function"
      ? await isSpaceOwner(prisma, actor)
      : false;
  const botVisibility = visibleBotWhere(actor.userId, spaceOwner);

  if (wants("conversation")) {
    const bots = await prisma.bot.findMany({
      where: {
        spaceId: actor.spaceId,
        archivedAt: null,
        OR: [
          { name: { contains: likeQuery, mode: "insensitive" } },
          { description: { contains: likeQuery, mode: "insensitive" } },
        ],
        AND: [botVisibility],
      },
      take: nameLimit,
    });
    for (const bot of bots) {
      pushInto(
        conversationHits,
        {
          kind: "conversation",
          botId: bot.id,
          botName: bot.name,
          title: bot.name,
          snippet: bot.description || displayName(bot.name, ""),
        },
        nameLimit * 2,
      );
    }
  }

  // Only groups that can actually be opened: not archived, and still holding
  // enough active-member bots (archiving bots can empty a group below the
  // minimum — those land on the Archived list instead of opening).
  const needsGroups =
    !botId && (wants("conversation") || wants("file") || wants("message") || wants("link"));
  let openableGroupIds: string[] = [];
  if (needsGroups) {
    signal?.throwIfAborted();
    const openableGroups = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        SELECT g.id FROM chat_groups g
        WHERE g."spaceId" = ${actor.spaceId}
          AND g."archivedAt" IS NULL
          ${groupId ? Prisma.sql`AND g.id = ${groupId}` : Prisma.empty}
          AND (
            SELECT COUNT(*) FROM chat_group_members gm
            INNER JOIN bots gb ON gb.id = gm."botId"
            WHERE gm."groupId" = g.id AND gb."archivedAt" IS NULL
          ) >= ${GROUP_MEMBER_MIN}
      `,
    );
    openableGroupIds = openableGroups.map(({ id }) => id);
  }

  if (wants("conversation") && openableGroupIds.length > 0) {
    const groups = await prisma.chatGroup.findMany({
      where: {
        spaceId: actor.spaceId,
        id: { in: openableGroupIds },
        name: { contains: likeQuery, mode: "insensitive" },
      },
      take: nameLimit,
    });
    for (const group of groups) {
      pushInto(
        conversationHits,
        {
          kind: "conversation",
          groupId: group.id,
          groupName: group.name,
          title: group.name,
          snippet: displayName(group.name, ""),
        },
        nameLimit * 2,
      );
    }
  }

  const contentBudget = Math.max(0, limit - conversationHits.length);
  const full = () => contentHits.length >= contentBudget;

  if (wants("file")) {
    const fileLimit = kind === "file" ? limit / 2 : SEARCH_LIMIT;
    signal?.throwIfAborted();
    const artifacts = await prisma.artifact.findMany({
      where: {
        spaceId: actor.spaceId,
        groupId: null,
        botId: { not: null },
        name: { contains: likeQuery, mode: "insensitive" },
        bot: { archivedAt: null, AND: [botVisibility] },
        AND: [memberVisibleWhere(actor.userId)],
        ...LISTED_ARTIFACT,
      },
      include: { bot: { select: { name: true } } },
      take: fileLimit,
    });
    const botArtifactMessages = await findArtifactMessages(
      prisma,
      actor,
      artifacts.flatMap((artifact) =>
        artifact.botId && artifact.bot ? [{ id: artifact.id, targetId: artifact.botId }] : [],
      ),
      "bot",
    );
    for (const artifact of artifacts) {
      if (!artifact.botId || !artifact.bot) continue;
      const message = botArtifactMessages.get(artifact.id);
      if (!message) continue;
      pushInto(
        contentHits,
        {
          kind: "file",
          botId: artifact.botId,
          botName: artifact.bot.name,
          title: artifact.name,
          snippet: fileSnippet(artifact),
          artifactId: artifact.id,
          messageId: message.id,
          seq: message.seq,
        },
        contentBudget,
      );
    }

    if (full()) return [...conversationHits, ...contentHits];

    signal?.throwIfAborted();
    const groupArtifacts = await prisma.artifact.findMany({
      where: {
        spaceId: actor.spaceId,
        groupId: { in: openableGroupIds },
        name: { contains: likeQuery, mode: "insensitive" },
        ...LISTED_ARTIFACT,
      },
      include: { group: { select: { name: true } } },
      take: fileLimit,
    });
    const groupArtifactMessages = await findArtifactMessages(
      prisma,
      actor,
      groupArtifacts.flatMap((artifact) =>
        artifact.groupId && artifact.group ? [{ id: artifact.id, targetId: artifact.groupId }] : [],
      ),
      "group",
    );
    for (const artifact of groupArtifacts) {
      if (!artifact.groupId || !artifact.group) continue;
      const message = groupArtifactMessages.get(artifact.id);
      if (!message) continue;
      pushInto(
        contentHits,
        {
          kind: "file",
          groupId: artifact.groupId,
          groupName: artifact.group.name,
          title: artifact.name,
          snippet: fileSnippet(artifact),
          artifactId: artifact.id,
          messageId: message.id,
          seq: message.seq,
        },
        contentBudget,
      );
    }

    if (full()) return [...conversationHits, ...contentHits];
  }

  if (wants("routine")) {
    signal?.throwIfAborted();
    const routines = await prisma.routine.findMany({
      where: {
        spaceId: actor.spaceId,
        OR: [
          { name: { contains: likeQuery, mode: "insensitive" } },
          { prompt: { contains: likeQuery, mode: "insensitive" } },
        ],
        bot: { archivedAt: null, AND: [botVisibility] },
        // As each bot's routine list shows them: never another member's private routines.
        AND: [routineActorVisibleWhere(actor.userId)],
      },
      include: { bot: { select: { name: true } } },
      take: limit,
    });
    for (const routine of routines) {
      pushInto(
        contentHits,
        {
          kind: "routine",
          botId: routine.botId,
          botName: routine.bot.name,
          title: routine.name,
          snippet: snippetAroundMatch(routine.prompt, query),
          routineId: routine.id,
        },
        contentBudget,
      );
    }

    if (full()) return [...conversationHits, ...contentHits];
  }

  if (!wants("message") && !wants("link")) {
    return [...conversationHits, ...contentHits].slice(0, limit);
  }

  signal?.throwIfAborted();
  const match = await messageMatch(prisma, actor.spaceId, query, limit);
  const scopes: MessageScope[] = [];
  if (!groupId) {
    scopes.push({
      destination: Prisma.sql`b.id AS "botId", b.name AS "botName"`,
      from: Prisma.sql`
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        INNER JOIN bots b ON b.id = COALESCE(t."botId", t."memberBotId") AND b."spaceId" = t."spaceId"
        WHERE t."spaceId" = ${actor.spaceId} AND b."archivedAt" IS NULL AND ${NOT_DELIVERY}
          AND ${visibleBotSql(actor.userId, spaceOwner, "b")}
          ${botId ? Prisma.sql`AND b.id = ${botId}` : Prisma.empty}
          -- The chat each member sees: a private bot's is their own, never the shared one.
          AND ((t."botId" IS NOT NULL AND b."conversationMode" = 'shared')
            OR (t."memberUserId" = ${actor.userId} AND b."conversationMode" = 'private'))`,
    });
  }
  if (!botId && openableGroupIds.length > 0) {
    scopes.push({
      destination: Prisma.sql`g.id AS "groupId", g.name AS "groupName"`,
      from: Prisma.sql`
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        INNER JOIN chat_groups g ON g.id = t."groupId" AND g."spaceId" = t."spaceId"
        WHERE t."spaceId" = ${actor.spaceId}
          AND g.id IN (${Prisma.join(openableGroupIds)})
          AND ${NOT_DELIVERY}`,
    });
  }
  for (const [scopeIndex, scope] of scopes.entries()) {
    // Under Messages across the whole space, split evenly so bot chats don't hide group chats.
    const scopeBudget =
      kind === "message" && !inChat && scopes.length > 1 && scopeIndex === 0
        ? Math.min(contentBudget, limit / 2)
        : contentBudget;
    for await (const rows of messagePages(prisma, match, scope, signal)) {
      for (const row of rows) {
        pushMessageHits(storedMessageBlocks(row).map(visibleTranscriptBlock), {
          botId: row.botId,
          botName: row.botName,
          groupId: row.groupId,
          groupName: row.groupName,
          messageId: row.id,
          seq: row.seq,
          query,
          wantMessages: wants("message"),
          wantLinks: wants("link"),
          push: (hit) => pushInto(contentHits, hit, scopeBudget),
        });
      }
      if (full()) return [...conversationHits, ...contentHits];
      if (contentHits.length >= scopeBudget) break;
    }
  }

  return [...conversationHits, ...contentHits].slice(0, limit);
}

function pushMessageHits(
  blocks: MessageBlock[],
  ctx: {
    botId?: string;
    botName?: string;
    groupId?: string;
    groupName?: string;
    messageId: string;
    seq: number;
    query: string;
    wantMessages: boolean;
    wantLinks: boolean;
    push: (hit: SearchHit) => void;
  },
) {
  // Discriminate on groupId (not name): empty group names must still target the group.
  const destination = ctx.groupId
    ? { groupId: ctx.groupId, groupName: ctx.groupName ?? "" }
    : { botId: ctx.botId!, botName: ctx.botName! };
  const title = ctx.groupId ? (ctx.groupName ?? "") : (ctx.botName ?? "");
  let messageHit = false;
  for (const block of blocks) {
    if (block.kind !== "text") continue;
    const text = block.text;
    if (ctx.wantMessages && matchesSearchQuery(ctx.query, text)) {
      ctx.push({
        kind: "message",
        ...destination,
        title,
        snippet: snippetAroundMatch(text, ctx.query),
        messageId: ctx.messageId,
        seq: ctx.seq,
      });
      messageHit = true;
    }
    if (ctx.wantLinks) {
      for (const url of extractLinksFromText(text)) {
        if (matchesSearchQuery(ctx.query, url)) {
          ctx.push({
            kind: "link",
            ...destination,
            title: url,
            snippet: snippetAroundMatch(text, ctx.query),
            messageId: ctx.messageId,
            seq: ctx.seq,
            url,
          });
        }
      }
    }
  }
  if (ctx.wantMessages && !messageHit && showsMatch(ctx.query, blocks)) {
    ctx.push({
      kind: "message",
      ...destination,
      title,
      snippet: ctx.query,
      messageId: ctx.messageId,
      seq: ctx.seq,
    });
  }
}

function showsMatch(query: string, value: unknown): boolean {
  if (typeof value === "string") return matchesSearchQuery(query, value);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([field, item]) =>
      (field === SHOWN_FIELD || !HIDDEN_FIELD.test(field)) && showsMatch(query, item),
  );
}
