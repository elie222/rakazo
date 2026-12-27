import { setImmediate } from "node:timers/promises";
import type { Actor, SearchHit } from "@rakazo/contracts";
import { GROUP_MEMBER_MIN, SEARCH_HITS_MAX } from "@rakazo/contracts";
import {
  displayName,
  escapeJsonSearchWildcards,
  escapeSearchWildcards,
  extractLinksFromText,
  findShownText,
  matchesSearchQuery,
  plainTextFromMarkdown,
  quotePattern,
  snippetAroundMatch,
  TEXTLESS_BLOCK_KINDS,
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
  SHOWN_MESSAGE,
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

/**
 * A delivery is the bot's prompt, hidden in chat, so it is never a result. Filtered before
 * paging so deliveries can't fill the candidate pages; `kind` stays plaintext when encrypted.
 */
const NOT_DELIVERY = Prisma.sql`NOT (m.blocks @> ${JSON.stringify([{ kind: "delivery" }])}::jsonb)`;

/** Rows the database can only narrow down: they may not contain the phrase. */
const CANDIDATES = { limit: SEARCH_LIMIT * 4, pages: 5 };

interface MessageMatch {
  sql: Prisma.Sql;
  /** Read in a window of its own, so neither predicate's rows crowd out the other's. */
  also?: Prisma.Sql;
  /** Of those rows, the ones that count toward the limit, where the database can tell. */
  counts?: Prisma.Sql;
  limit: number;
  pages: number;
}

async function messageMatch(
  prisma: PrismaClient,
  spaceId: string,
  query: string,
  kind: SearchHit["kind"] | undefined,
): Promise<MessageMatch> {
  const quoted = quotePattern(query, "json");
  const words = shownWords(query);
  const any = (predicates: Prisma.Sql[]) => Prisma.sql`(${Prisma.join(predicates, " OR ")})`;
  const typed = (text: Prisma.Sql) =>
    quoted
      ? Prisma.sql`${text} ~* ${quoted}`
      : Prisma.sql`${text} ILIKE ${`%${escapeJsonSearchWildcards(query)}%`}`;
  const plaintext = typed(Prisma.sql`m.blocks::text`);
  const encryption = contentEncryptionOf(prisma);
  const tokens = async (domain: "prefix" | "han-pair") =>
    (await encryption?.messageSearchTokens(spaceId, query, domain)) ?? [];
  const [prefixTokens, pairTokens] = await Promise.all([tokens("prefix"), tokens("han-pair")]);
  const indexed = (sets: number[][]) =>
    sets
      .filter((tokens) => tokens.length)
      .map((tokens) => Prisma.sql`m."searchTokens" @> ${tokens}::int[]`);
  const prefixes = indexed(prefixTokens);
  const pairs = indexed(pairTokens);
  const plaintextRow = Prisma.sql`(${UNINDEXED_MESSAGE} AND ${plaintext})`;
  if (kind === "message") {
    const pattern = words.map((word) => [...word].join(WORD_FORMATTING)).join(".*");
    const shown = Prisma.sql`m.blocks::text ~* ${pattern}`;
    const counts = any([
      INDEXED_MESSAGE,
      Prisma.sql`${BLOCK_VALUES} ~* ${pattern}`,
      typed(BLOCK_VALUES),
    ]);
    // One plain word is found as typed too, so a second read would only repeat it.
    if (!prefixTokens.length && words[0] === query) return { sql: shown, counts, ...CANDIDATES };
    return {
      sql: any([...prefixes, ...pairs, plaintextRow]),
      // The newest messages again, for text the index or the stored Markdown splits up.
      also: any([INDEXED_MESSAGE, shown]),
      counts,
      ...CANDIDATES,
    };
  }
  // No keys: nothing in the space was ever encrypted (encryption off from the start).
  // Each row is a hit then, unless only its links count.
  if (!prefixTokens.length)
    return {
      sql: plaintext,
      ...(kind === "link" ? CANDIDATES : { limit: SEARCH_LIMIT, pages: 1 }),
    };
  if (!prefixes.length && !pairs.length)
    return { sql: any([INDEXED_MESSAGE, plaintext]), limit: UNINDEXED_SCAN_LIMIT, pages: 1 };
  return {
    sql: any([...prefixes, plaintextRow]),
    also: pairs.length ? any(pairs) : undefined,
    ...CANDIDATES,
  };
}

/** Bold, italics, strikethrough and code can start or end inside a word; underscores cannot. */
const WORD_FORMATTING = "[*~`]*";

/**
 * What a message says, without the names of its fields and kinds, which match words like "text",
 * and without blocks whose text the chat never shows, such as a tool's steps.
 */
const textless = TEXTLESS_BLOCK_KINDS.map((kind) => `@.kind == "${kind}"`).join(" || ");
const BLOCK_VALUES = Prisma.sql`jsonb_path_query_array(m.blocks, ${`$[*] ? (@.type() == "object" && !(${textless})).keyvalue() ? (@.key != "kind").value`}::jsonpath)::text`;

/**
 * The query's words, which may have any Markdown or link target between them. Scripts without
 * letter case, such as Han, may not space their words, so each letter counts as one. An accented
 * letter is left out, as text may store the accent on its own.
 */
function shownWords(query: string): string[] {
  const plain = query.normalize("NFD").replace(/[\p{Lu}\p{Ll}]\p{M}+/gu, " ");
  return plain.match(/[\p{Lu}\p{Ll}\p{N}]+|\p{L}\p{M}*/gu) ?? [];
}

interface MessageScope {
  destination: Prisma.Sql;
  from: Prisma.Sql;
}

interface SearchMessage {
  id: string;
  threadId: string;
  seq: number;
  role: string;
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
  const select = Prisma.sql`SELECT m.id, m."threadId", m.seq, m.role, m.blocks, ${scope.destination}`;
  const order = Prisma.sql`ORDER BY m."createdAt" DESC, m.id DESC`;
  // The limit counts only what people see. That is checked from the newest match until the limit is
  // full, not on every match: OFFSET 0 keeps Postgres from moving the check into the inner reads.
  const newest = (predicate: Prisma.Sql, limit: number, offset = 0) => Prisma.sql`
    SELECT matched.*, m."threadId", m.seq, m.role, m.blocks
    FROM (
      SELECT m.id, m."createdAt", ${scope.destination} ${scope.from} AND ${predicate} ${order} OFFSET 0
    ) matched
    CROSS JOIN LATERAL (SELECT * FROM messages WHERE id = matched.id OFFSET 0) m
    WHERE ${SHOWN_MESSAGE} AND ${match.counts ?? Prisma.sql`true`}
    ORDER BY matched."createdAt" DESC, matched.id DESC
    LIMIT ${limit} OFFSET ${offset}`;
  const encryption = contentEncryptionOf(prisma);
  const open = async (rows: SearchMessage[]) =>
    (await encryption?.openRows("Message", rows)) ?? rows;
  if (!match.also) {
    for (let page = 0; page < match.pages; page++) {
      signal?.throwIfAborted();
      const rows = await prisma.$queryRaw<SearchMessage[]>(
        newest(match.sql, match.limit, page * match.limit),
      );
      signal?.throwIfAborted();
      yield await open(rows);
      if (rows.length < match.limit) break;
    }
    return;
  }

  // Limit both predicates independently, then deduplicate the selected IDs.
  // A match can be outside the first window and inside the second.
  signal?.throwIfAborted();
  const budget = match.limit * match.pages;
  const window = (predicate: Prisma.Sql) => Prisma.sql`
    (SELECT id, "createdAt" FROM (${newest(predicate, budget)}) newest)`;
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM (${window(match.sql)} UNION ${window(match.also)}) candidates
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

/** How the names and prompts in a space write a query with quotes, for filters that take no pattern. */
async function nameSpellings(
  prisma: PrismaClient,
  spaceId: string,
  pattern: string,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ spelling: string }>>(Prisma.sql`
    SELECT DISTINCT lower(substring(words FROM ${`(?i)${pattern}`})) AS spelling
    FROM (
      SELECT unnest(ARRAY[name, description]) AS words FROM bots WHERE "spaceId" = ${spaceId}
      UNION ALL SELECT name FROM chat_groups WHERE "spaceId" = ${spaceId}
      UNION ALL SELECT name FROM artifacts WHERE "spaceId" = ${spaceId}
      UNION ALL SELECT unnest(ARRAY[name, prompt]) FROM routines WHERE "spaceId" = ${spaceId}
    ) named
    WHERE words ~* ${pattern}`);
  return rows.map(({ spelling }) => spelling);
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
  const textOnly = kind === "message";
  const wants = (candidate: SearchHit["kind"]) => !kind || kind === candidate;
  const limit = kind ? SEARCH_HITS_MAX : SEARCH_LIMIT;
  const nameLimit = kind ? SEARCH_LIMIT : CONVERSATION_HIT_LIMIT;
  const query = q.trim();
  // Postgres stores no NUL byte in text or jsonb, so a query containing one matches nothing.
  if (!query || query.includes("\u0000")) return [];
  // The database side has to match the text the user typed, the way
  // `matchesSearchQuery` does in memory: a `%` or `_` would otherwise widen
  // the match, and a `\` would swallow the character after it.
  const quoted = textOnly ? undefined : quotePattern(query, "text");
  const spellings = quoted && (await nameSpellings(prisma, actor.spaceId, quoted));
  const having = (field: "name" | "description" | "prompt") => {
    const filter = (text: string) => ({
      [field]: { contains: escapeSearchWildcards(text), mode: "insensitive" as const },
    });
    return spellings ? { OR: spellings.map(filter) } : filter(query);
  };

  const conversationHits: SearchHit[] = [];
  const contentHits: SearchHit[] = [];
  const seen = new Set<string>();

  function pushInto(bucket: SearchHit[], hit: SearchHit, limit: number) {
    const key = [
      hit.kind,
      hit.botId ?? "",
      hit.groupId ?? "",
      hit.messageId ?? "",
      hit.artifactId ?? "",
      hit.routineId ?? "",
      hit.url ?? "",
    ].join(":");
    if (!wants(hit.kind) || seen.has(key) || bucket.length >= limit) return;
    seen.add(key);
    bucket.push(hit);
  }

  signal?.throwIfAborted();
  const spaceOwner =
    typeof prisma.spaceMember?.findUnique === "function"
      ? await isSpaceOwner(prisma, actor)
      : false;
  const botVisibility = visibleBotWhere(actor.userId, spaceOwner);
  const bots = await prisma.bot.findMany({
    where: {
      spaceId: actor.spaceId,
      archivedAt: null,
      OR: [having("name"), having("description")],
      AND: [botVisibility],
    },
    take: wants("conversation") ? nameLimit : 0,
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

  // Only groups that can actually be opened: not archived, and still holding
  // enough active-member bots (archiving bots can empty a group below the
  // minimum — those land on the Archived list instead of opening).
  signal?.throwIfAborted();
  const openableGroups = await prisma.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`
      SELECT g.id FROM chat_groups g
      WHERE g."spaceId" = ${actor.spaceId}
        AND g."archivedAt" IS NULL
        AND (
          SELECT COUNT(*) FROM chat_group_members gm
          INNER JOIN bots gb ON gb.id = gm."botId"
          WHERE gm."groupId" = g.id AND gb."archivedAt" IS NULL
        ) >= ${GROUP_MEMBER_MIN}
    `,
  );
  const openableGroupIds = openableGroups.map(({ id }) => id);
  const groups = await prisma.chatGroup.findMany({
    where: {
      spaceId: actor.spaceId,
      id: { in: openableGroupIds },
      ...having("name"),
    },
    take: wants("conversation") ? nameLimit : 0,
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

  const contentBudget = Math.max(0, limit - conversationHits.length);
  const full = () => contentHits.length >= contentBudget;

  signal?.throwIfAborted();
  const artifacts = await prisma.artifact.findMany({
    where: {
      spaceId: actor.spaceId,
      groupId: null,
      botId: { not: null },
      ...having("name"),
      bot: { archivedAt: null, AND: [botVisibility] },
      AND: [memberVisibleWhere(actor.userId)],
      ...LISTED_ARTIFACT,
    },
    include: { bot: { select: { name: true } } },
    take: wants("file") ? SEARCH_LIMIT : 0,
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
        snippet: `${artifact.mimeType}, ${artifact.size} bytes`,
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
      ...having("name"),
      ...LISTED_ARTIFACT,
    },
    include: { group: { select: { name: true } } },
    take: wants("file") ? SEARCH_LIMIT : 0,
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
        snippet: `${artifact.mimeType}, ${artifact.size} bytes`,
        artifactId: artifact.id,
        messageId: message.id,
        seq: message.seq,
      },
      contentBudget,
    );
  }

  if (full()) return [...conversationHits, ...contentHits];

  signal?.throwIfAborted();
  const routines = await prisma.routine.findMany({
    where: {
      spaceId: actor.spaceId,
      OR: [having("name"), having("prompt")],
      bot: { archivedAt: null, AND: [botVisibility] },
      // As each bot's routine list shows them: never another member's private routines.
      AND: [routineActorVisibleWhere(actor.userId)],
    },
    include: { bot: { select: { name: true } } },
    take: wants("routine") ? limit : 0,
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

  if (full() || !(wants("message") || wants("link"))) return [...conversationHits, ...contentHits];

  signal?.throwIfAborted();
  const match = await messageMatch(prisma, actor.spaceId, query, kind);
  const scopes: MessageScope[] = [
    {
      destination: Prisma.sql`b.id AS "botId", b.name AS "botName"`,
      from: Prisma.sql`
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        INNER JOIN bots b ON b.id = COALESCE(t."botId", t."memberBotId") AND b."spaceId" = t."spaceId"
        WHERE t."spaceId" = ${actor.spaceId} AND b."archivedAt" IS NULL AND ${NOT_DELIVERY}
          AND ${visibleBotSql(actor.userId, spaceOwner, "b")}
          -- The chat each member sees: a private bot's is their own, never the shared one.
          AND ((t."botId" IS NOT NULL AND b."conversationMode" = 'shared')
            OR (t."memberUserId" = ${actor.userId} AND b."conversationMode" = 'private'))
          ${inChat ? Prisma.sql`AND b.id = ${botId ?? null}` : Prisma.empty}`,
    },
    {
      destination: Prisma.sql`g.id AS "groupId", g.name AS "groupName"`,
      from: Prisma.sql`
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        INNER JOIN chat_groups g ON g.id = t."groupId" AND g."spaceId" = t."spaceId"
        WHERE t."spaceId" = ${actor.spaceId}
          AND g.id IN (${Prisma.join(openableGroupIds.length ? openableGroupIds : [null])})
          AND ${NOT_DELIVERY}
          ${inChat ? Prisma.sql`AND g.id = ${groupId ?? null}` : Prisma.empty}`,
    },
  ];
  for (const scope of scopes) {
    // Under Messages, bot chats and group chats get half each, so neither hides the other.
    const budget = textOnly && !inChat ? contentHits.length + limit / 2 : contentBudget;
    for await (const rows of messagePages(prisma, match, scope, signal)) {
      for (const row of rows) {
        for (const hit of messageHits(row, query, textOnly)) pushInto(contentHits, hit, budget);
        // Reading a long message takes a while, so other requests get a turn after each one.
        await setImmediate();
        signal?.throwIfAborted();
      }
      if (full()) return [...conversationHits, ...contentHits];
      if (contentHits.length >= budget) break;
    }
  }

  return [...conversationHits, ...contentHits].slice(0, limit);
}

function messageHits(row: SearchMessage, query: string, textOnly: boolean): SearchHit[] {
  const blocks = storedMessageBlocks(row);
  // Discriminate on groupId (not name): empty group names must still target the group.
  const destination = row.groupId
    ? { groupId: row.groupId, groupName: row.groupName ?? "" }
    : { botId: row.botId!, botName: row.botName! };
  const title = (row.groupId ? row.groupName : row.botName) ?? "";
  const place = { messageId: row.id, seq: row.seq };
  const message = (snippet: string): SearchHit => ({
    kind: "message",
    ...destination,
    title,
    snippet,
    ...place,
  });
  if (textOnly) {
    const shown = findShownText({ role: row.role, blocks }, query);
    return shown ? [message(snippetAroundMatch(shown.text, query))] : [];
  }
  const hits: SearchHit[] = [];
  for (const block of blocks) {
    if (block.kind !== "text") continue;
    const text = matchingText(block.text, query);
    if (text) hits.push(message(snippetAroundMatch(text, query)));
    for (const url of extractLinksFromText(block.text))
      if (matchesSearchQuery(query, url))
        hits.push({
          kind: "link",
          ...destination,
          title: url,
          snippet: snippetAroundMatch(block.text, query),
          ...place,
          url,
        });
  }
  if (
    !hits.some((hit) => hit.kind === "message") &&
    matchesSearchQuery(query, JSON.stringify(blocks))
  )
    hits.push(message(query));
  return hits;
}

/** The text as stored when the query is in it, or else without the Markdown that splits a match. */
function matchingText(text: string, query: string): string | undefined {
  if (matchesSearchQuery(query, text)) return text;
  const plain = plainTextFromMarkdown(text, { maxSource: text.length });
  return matchesSearchQuery(query, plain) ? plain : undefined;
}
