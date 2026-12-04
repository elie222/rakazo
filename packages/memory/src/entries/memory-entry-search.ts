import { DEFAULT_MEMORY_TOPIC } from "./memory-entry-parse.js";
import type {
  ColdTopicSummary,
  MemoryEntryRecord,
  MemorySearchHit,
  MemorySearchOptions,
  MemorySearchResponse,
} from "./types.js";

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_COLD_TOPICS_SHOWN = 5;

const EN_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "with",
  "is",
  "are",
  "was",
  "were",
]);

const CJK_RUN_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const IDENTIFIER_PATTERN =
  /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|(?=[a-z0-9-_./]*\d)[a-z0-9]+(?:[-_./][a-z0-9]+)+/gi;
const WORD_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

interface QueryFeatures {
  rawLower: string;
  identifiers: string[];
  latinTokens: string[];
  cjkPhrases: string[];
  cjkBigrams: string[];
  cjkUnigrams: string[];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractQueryFeatures(query: string): QueryFeatures {
  const rawLower = query.trim().toLowerCase();
  const identifiers = [...new Set((query.match(IDENTIFIER_PATTERN) ?? []).map((id) => id.trim()))];

  const cjkPhrases: string[] = [];
  const cjkBigrams = new Set<string>();
  const cjkUnigrams = new Set<string>();

  for (const match of query.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0];
    if (run.length >= 2) cjkPhrases.push(run);
    for (let i = 0; i < run.length; i += 1) {
      cjkUnigrams.add(run[i]!);
      if (i + 1 < run.length) {
        cjkBigrams.add(run.slice(i, i + 2));
      }
    }
  }

  const strippedForLatin = query.replace(CJK_RUN_PATTERN, " ").replace(IDENTIFIER_PATTERN, " ");
  const rawWords = [...(strippedForLatin.match(WORD_TOKEN_PATTERN) ?? [])].map((token) =>
    token.toLowerCase(),
  );
  const nonStopWords = rawWords.filter(
    (token) => !EN_STOPWORDS.has(token) && (token.length >= 2 || /\d/.test(token)),
  );
  const latinTokens = [...new Set(nonStopWords.length > 0 ? nonStopWords : rawWords)];

  return {
    rawLower,
    identifiers,
    latinTokens,
    cjkPhrases: [...new Set(cjkPhrases)],
    cjkBigrams: [...cjkBigrams],
    cjkUnigrams: [...cjkUnigrams],
  };
}

function scoreEntryAgainstFeatures(entry: MemoryEntryRecord, features: QueryFeatures): number {
  const content = entry.content;
  const topic = entry.topic;
  const contentLower = content.toLowerCase();
  const topicLower = topic.toLowerCase();
  let score = 0;

  if (features.rawLower.length >= 3) {
    if (contentLower.includes(features.rawLower)) score += 8;
    if (topicLower.includes(features.rawLower)) score += 5;
  }

  for (const identifier of features.identifiers) {
    const lowerId = identifier.toLowerCase();
    if (contentLower.includes(lowerId)) {
      score += content.includes(identifier) ? 12 : 10;
    }
    if (topicLower.includes(lowerId)) {
      score += 6;
    }
  }

  for (const token of features.latinTokens) {
    const boundary = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(token)}(?![\\p{L}\\p{N}])`, "u");
    if (boundary.test(contentLower)) {
      score += /\d/.test(token) ? 5 : 3;
    } else if (contentLower.includes(token)) {
      score += 1.5;
    }
    if (topicLower.includes(token)) {
      score += 2;
    }
  }

  for (const phrase of features.cjkPhrases) {
    if (content.includes(phrase)) score += 6;
    if (topic.includes(phrase)) score += 4;
  }

  for (const bigram of features.cjkBigrams) {
    if (content.includes(bigram)) score += 2.5;
    if (topic.includes(bigram)) score += 2;
  }

  // Unigrams act as fallback when only single-char CJK terms exist or to break ties.
  let unigramHits = 0;
  for (const unigram of features.cjkUnigrams) {
    if (content.includes(unigram) || topic.includes(unigram)) {
      unigramHits += 0.5;
    }
  }
  score += Math.min(unigramHits, 3);

  return score;
}

function toHit(entry: MemoryEntryRecord, score: number): MemorySearchHit {
  return {
    entry,
    score,
    archived: entry.tier === "archived",
    expiresAt: entry.expiresAt,
    endsWhen: entry.endsWhen,
  };
}

function compareHitPriority(left: MemorySearchHit, right: MemorySearchHit): number {
  if (right.score !== left.score) return right.score - left.score;
  if (left.archived !== right.archived) return left.archived ? 1 : -1;
  if (right.entry.importance !== left.entry.importance) {
    return right.entry.importance - left.entry.importance;
  }
  const updatedDiff = right.entry.updatedAt.getTime() - left.entry.updatedAt.getTime();
  if (updatedDiff !== 0) return updatedDiff;
  const createdDiff = right.entry.createdAt.getTime() - left.entry.createdAt.getTime();
  if (createdDiff !== 0) return createdDiff;
  if (left.entry.id === right.entry.id) return 0;
  return left.entry.id < right.entry.id ? -1 : 1;
}

function matchesScopePermission(entry: MemoryEntryRecord, options: MemorySearchOptions): boolean {
  if (entry.spaceId !== options.spaceId) return false;
  if (!options.includeSuperseded && entry.supersededById !== null) return false;
  const inPermissionBoundary =
    entry.scope === "user" || (entry.scope === "bot" && entry.botId === options.botId);
  if (!inPermissionBoundary) return false;

  const requestedScope = options.scope ?? "all";
  if (requestedScope === "bot") return entry.scope === "bot" && entry.botId === options.botId;
  if (requestedScope === "user" || requestedScope === "shared") return entry.scope === "user";
  return true;
}

function topicMatchRank(entryTopic: string, requestedTopic: string): number {
  const actual = entryTopic.trim().toLowerCase();
  const wanted = requestedTopic.trim().toLowerCase();
  if (actual === wanted) return 2;
  if (actual.includes(wanted)) return 1;
  return 0;
}

/**
 * Builds the Cold memory topic directory (top 5 topics sorted by count DESC then topic ASC,
 * folding remaining topics into `Other (N)`). Returns an empty list when cold+archived count is 0.
 */
export function buildColdTopicDirectory(entries: readonly MemoryEntryRecord[]): {
  coldTopics: ColdTopicSummary[];
  totalColdCount: number;
} {
  const counts = new Map<string, number>();
  let totalColdCount = 0;

  for (const entry of entries) {
    if (entry.supersededById !== null) continue;
    if (entry.tier !== "cold" && entry.tier !== "archived") continue;
    totalColdCount += 1;
    const topic = entry.topic.trim() || DEFAULT_MEMORY_TOPIC;
    counts.set(topic, (counts.get(topic) ?? 0) + 1);
  }

  if (totalColdCount === 0) {
    return { coldTopics: [], totalColdCount: 0 };
  }

  const sorted: ColdTopicSummary[] = [...counts.entries()]
    .map(([topic, count]) => ({ topic, count }))
    .sort((left, right) => {
      if (right.count !== left.count) return right.count - left.count;
      if (left.topic === right.topic) return 0;
      return left.topic < right.topic ? -1 : 1;
    });

  if (sorted.length <= MAX_COLD_TOPICS_SHOWN) {
    return { coldTopics: sorted, totalColdCount };
  }

  const top = sorted.slice(0, MAX_COLD_TOPICS_SHOWN);
  const otherCount = sorted.slice(MAX_COLD_TOPICS_SHOWN).reduce((sum, item) => sum + item.count, 0);
  return {
    coldTopics: [...top, { topic: "Other", count: otherCount }],
    totalColdCount,
  };
}

/**
 * Searches decrypted memory entries within the bot's permission boundary across 4 modes:
 * 1) topic-only whole-topic retrieval, 2) query-only bilingual scoring,
 * 3) topic + query combined, 4) empty query & topic -> cold directory only.
 */
export function searchMemoryEntries(
  entries: readonly MemoryEntryRecord[],
  options: MemorySearchOptions,
): MemorySearchResponse {
  const scoped = entries.filter((entry) => matchesScopePermission(entry, options));
  const { coldTopics, totalColdCount } = buildColdTopicDirectory(scoped);
  const limit = Math.max(1, options.limit ?? DEFAULT_SEARCH_LIMIT);
  const topic = options.topic?.trim() ?? "";
  const query = options.query?.trim() ?? "";

  if (!topic && !query) {
    return { hits: [], coldTopics, totalColdCount };
  }

  if (topic && !query) {
    const hits = scoped
      .map((entry) => ({ entry, rank: topicMatchRank(entry.topic, topic) }))
      .filter(({ rank }) => rank > 0)
      .map(({ entry, rank }) => toHit(entry, rank))
      .sort(compareHitPriority)
      .slice(0, limit);
    return { hits, coldTopics, totalColdCount };
  }

  const features = extractQueryFeatures(query);

  if (!topic && query) {
    const hits = scoped
      .map((entry) => toHit(entry, scoreEntryAgainstFeatures(entry, features)))
      .filter((hit) => hit.score > 0)
      .sort(compareHitPriority)
      .slice(0, limit);
    return { hits, coldTopics, totalColdCount };
  }

  // Topic + query: in-topic query hits first, supplemented by remaining core rules in that topic.
  const inTopic = scoped
    .map((entry) => ({ entry, rank: topicMatchRank(entry.topic, topic) }))
    .filter(({ rank }) => rank > 0);
  const matched: MemorySearchHit[] = [];
  const supplemental: MemorySearchHit[] = [];

  for (const { entry, rank } of inTopic) {
    const queryScore = scoreEntryAgainstFeatures(entry, features);
    if (queryScore > 0) {
      matched.push(toHit(entry, queryScore + rank));
    } else {
      supplemental.push(toHit(entry, rank * 0.1));
    }
  }

  matched.sort(compareHitPriority);
  supplemental.sort(compareHitPriority);
  return {
    hits: [...matched, ...supplemental].slice(0, limit),
    coldTopics,
    totalColdCount,
  };
}
