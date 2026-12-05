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
const OVERFLOW_TOPIC_CANDIDATES = ["Other", "Other topics", "More cold topics"] as const;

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
const ASCII_CANDIDATE_PATTERN = /[a-z0-9._%+/@-]+/gi;
const WORD_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const WORD_CHAR_PATTERN = /^[\p{L}\p{N}]$/u;
const EMAIL_LOCAL_PATTERN = /^[a-z0-9._%+-]+$/i;
const EMAIL_DOMAIN_LABEL_PATTERN = /^[a-z0-9-]+$/i;
const EMAIL_TLD_PATTERN = /^[a-z]{2,}$/i;

interface QueryFeatures {
  rawLower: string;
  identifiers: string[];
  latinTokens: string[];
  cjkPhrases: string[];
  cjkBigrams: string[];
  cjkUnigrams: string[];
}

function hasWholeWord(text: string, word: string): boolean {
  if (!word) return false;
  let idx = text.indexOf(word);
  while (idx !== -1) {
    const before = idx > 0 ? text[idx - 1]! : "";
    const after = idx + word.length < text.length ? text[idx + word.length]! : "";
    if (
      (!before || !WORD_CHAR_PATTERN.test(before)) &&
      (!after || !WORD_CHAR_PATTERN.test(after))
    ) {
      return true;
    }
    idx = text.indexOf(word, idx + 1);
  }
  return false;
}

function isAsciiAlnum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isCodeSeparator(code: number): boolean {
  return code === 45 || code === 95 || code === 46 || code === 47; // - _ . /
}

function isEmailToken(token: string): boolean {
  const at = token.indexOf("@");
  if (at <= 0 || at !== token.lastIndexOf("@")) return false;
  const local = token.slice(0, at);
  const domain = token.slice(at + 1);
  if (!EMAIL_LOCAL_PATTERN.test(local) || !domain.includes(".")) return false;
  const labels = domain.split(".");
  if (labels.some((label) => !EMAIL_DOMAIN_LABEL_PATTERN.test(label))) return false;
  return EMAIL_TLD_PATTERN.test(labels[labels.length - 1] ?? "");
}

function extractIdentifiers(query: string): { identifiers: string[]; stripped: string } {
  const spans: Array<{ start: number; end: number; value: string }> = [];

  for (const match of query.matchAll(ASCII_CANDIDATE_PATTERN)) {
    const raw = match[0];
    const base = match.index ?? 0;

    if (raw.includes("@")) {
      let end = raw.length;
      while (end > 0 && !isAsciiAlnum(raw.charCodeAt(end - 1))) {
        end -= 1;
      }
      const candidate = raw.slice(0, end);
      if (isEmailToken(candidate)) {
        spans.push({ start: base, end: base + end, value: candidate });
        continue;
      }
    }

    let i = 0;
    while (i < raw.length) {
      if (!isAsciiAlnum(raw.charCodeAt(i))) {
        i += 1;
        continue;
      }
      const segStart = i;
      let hasDigit = false;
      let hasSep = false;
      while (i < raw.length && isAsciiAlnum(raw.charCodeAt(i))) {
        if (isAsciiDigit(raw.charCodeAt(i))) hasDigit = true;
        i += 1;
      }
      let segEnd = i;
      while (i < raw.length && isCodeSeparator(raw.charCodeAt(i))) {
        const next = i + 1;
        if (next >= raw.length || !isAsciiAlnum(raw.charCodeAt(next))) {
          break;
        }
        hasSep = true;
        i = next;
        while (i < raw.length && isAsciiAlnum(raw.charCodeAt(i))) {
          if (isAsciiDigit(raw.charCodeAt(i))) hasDigit = true;
          i += 1;
        }
        segEnd = i;
      }
      if (hasSep && hasDigit) {
        spans.push({
          start: base + segStart,
          end: base + segEnd,
          value: raw.slice(segStart, segEnd),
        });
      }
    }
  }

  if (spans.length === 0) {
    return { identifiers: [], stripped: query };
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    parts.push(query.slice(cursor, span.start), " ");
    cursor = span.end;
  }
  parts.push(query.slice(cursor));

  return {
    identifiers: [...new Set(spans.map((span) => span.value))],
    stripped: parts.join(""),
  };
}

function extractQueryFeatures(query: string): QueryFeatures {
  const rawLower = query.trim().toLowerCase();
  const { identifiers, stripped } = extractIdentifiers(query);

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

  const strippedForLatin = stripped.replace(CJK_RUN_PATTERN, " ");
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
    if (hasWholeWord(contentLower, token)) {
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

interface BuiltColdTopicDirectory {
  coldTopics: ColdTopicSummary[];
  totalColdCount: number;
  overflowLabel: string | null;
  overflowTopicKeys: ReadonlySet<string>;
}

function topicKey(rawTopic: string): string {
  return (rawTopic.trim() || DEFAULT_MEMORY_TOPIC).toLowerCase();
}

function pickOverflowLabel(existingLowerTopics: ReadonlySet<string>): string {
  for (const candidate of OVERFLOW_TOPIC_CANDIDATES) {
    if (!existingLowerTopics.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  let suffix = 2;
  while (existingLowerTopics.has(`other topics (${suffix})`)) {
    suffix += 1;
  }
  return `Other topics (${suffix})`;
}

function buildColdTopicDirectoryFromCounts(
  counts: ReadonlyMap<string, number>,
  totalColdCount: number,
): BuiltColdTopicDirectory {
  if (totalColdCount === 0 || counts.size === 0) {
    return {
      coldTopics: [],
      totalColdCount: 0,
      overflowLabel: null,
      overflowTopicKeys: new Set(),
    };
  }

  const sorted: ColdTopicSummary[] = [...counts.entries()]
    .map(([topic, count]) => ({ topic, count }))
    .sort((left, right) => {
      if (right.count !== left.count) return right.count - left.count;
      if (left.topic === right.topic) return 0;
      return left.topic < right.topic ? -1 : 1;
    });

  if (sorted.length <= MAX_COLD_TOPICS_SHOWN) {
    return {
      coldTopics: sorted,
      totalColdCount,
      overflowLabel: null,
      overflowTopicKeys: new Set(),
    };
  }

  const top = sorted.slice(0, MAX_COLD_TOPICS_SHOWN);
  const rest = sorted.slice(MAX_COLD_TOPICS_SHOWN);
  const otherCount = rest.reduce((sum, item) => sum + item.count, 0);
  const overflowLabel = pickOverflowLabel(new Set(sorted.map((item) => topicKey(item.topic))));
  const overflowTopicKeys = new Set(rest.map((item) => topicKey(item.topic)));
  return {
    coldTopics: [...top, { topic: overflowLabel, count: otherCount }],
    totalColdCount,
    overflowLabel,
    overflowTopicKeys,
  };
}

/**
 * Builds the Cold memory topic directory (top 5 topics sorted by count DESC then topic ASC,
 * folding remaining topics under a non-colliding aggregate label such as `Other`).
 * Returns an empty list when cold+archived count is 0.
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

  const built = buildColdTopicDirectoryFromCounts(counts, totalColdCount);
  return { coldTopics: built.coldTopics, totalColdCount: built.totalColdCount };
}

export interface MemorySearchAccumulator {
  addBatch(entries: readonly MemoryEntryRecord[]): void;
  needsOverflowTopicPass(): ReadonlySet<string> | null;
  startOverflowPass(overflowKeys: ReadonlySet<string>): void;
  addOverflowBatch(entries: readonly MemoryEntryRecord[]): void;
  finish(): MemorySearchResponse;
}

/**
 * Stateful bounded-memory search accumulator supporting batched cursor scans, complete cold-topic
 * tallying after decryption, top-K pruning per batch, and optional overflow-bucket recall.
 */
export function createMemorySearchAccumulator(
  options: MemorySearchOptions,
): MemorySearchAccumulator {
  const limit = Math.max(1, options.limit ?? DEFAULT_SEARCH_LIMIT);
  const topic = options.topic?.trim() ?? "";
  const query = options.query?.trim() ?? "";
  const topicLower = topic.toLowerCase();
  const features = query ? extractQueryFeatures(query) : null;

  const counts = new Map<string, number>();
  let totalColdCount = 0;
  let matched: MemorySearchHit[] = [];
  let supplemental: MemorySearchHit[] = [];
  let directory: BuiltColdTopicDirectory | null = null;
  let overflowKeys: ReadonlySet<string> | null = null;

  const trimHits = (hits: MemorySearchHit[]) => {
    if (hits.length === 0) return hits;
    hits.sort(compareHitPriority);
    return hits.length > limit ? hits.slice(0, limit) : hits;
  };

  const getDirectory = () => {
    directory ??= buildColdTopicDirectoryFromCounts(counts, totalColdCount);
    return directory;
  };

  return {
    addBatch(entries) {
      for (const entry of entries) {
        if (!matchesScopePermission(entry, options)) continue;

        if (entry.supersededById === null && (entry.tier === "cold" || entry.tier === "archived")) {
          totalColdCount += 1;
          const label = entry.topic.trim() || DEFAULT_MEMORY_TOPIC;
          counts.set(label, (counts.get(label) ?? 0) + 1);
        }

        if (!topic && !query) continue;

        if (topic && !query) {
          const rank = topicMatchRank(entry.topic, topic);
          if (rank > 0) matched.push(toHit(entry, rank));
          continue;
        }

        if (!topic && features) {
          const score = scoreEntryAgainstFeatures(entry, features);
          if (score > 0) matched.push(toHit(entry, score));
          continue;
        }

        if (features) {
          const rank = topicMatchRank(entry.topic, topic);
          if (rank <= 0) continue;
          const queryScore = scoreEntryAgainstFeatures(entry, features);
          if (queryScore > 0) {
            matched.push(toHit(entry, queryScore + rank));
          } else {
            supplemental.push(toHit(entry, rank * 0.1));
          }
        }
      }
      matched = trimHits(matched);
      supplemental = trimHits(supplemental);
    },

    needsOverflowTopicPass() {
      if (!topic) return null;
      const dir = getDirectory();
      if (!dir.overflowLabel || topicLower !== dir.overflowLabel.toLowerCase()) {
        return null;
      }
      return dir.overflowTopicKeys;
    },

    startOverflowPass(keys) {
      overflowKeys = keys;
      matched = [];
      supplemental = [];
    },

    addOverflowBatch(entries) {
      if (!overflowKeys) return;
      for (const entry of entries) {
        if (!matchesScopePermission(entry, options)) continue;
        if (entry.supersededById !== null) continue;
        if (entry.tier !== "cold" && entry.tier !== "archived") continue;
        if (!overflowKeys.has(topicKey(entry.topic))) continue;

        if (!features) {
          matched.push(toHit(entry, 2));
        } else {
          const queryScore = scoreEntryAgainstFeatures(entry, features);
          if (queryScore > 0) {
            matched.push(toHit(entry, queryScore + 2));
          } else {
            supplemental.push(toHit(entry, 0.2));
          }
        }
      }
      matched = trimHits(matched);
      supplemental = trimHits(supplemental);
    },

    finish() {
      const dir = getDirectory();
      return {
        hits: [...matched, ...supplemental].slice(0, limit),
        coldTopics: dir.coldTopics,
        totalColdCount: dir.totalColdCount,
      };
    },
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
  const acc = createMemorySearchAccumulator(options);
  acc.addBatch(entries);
  const overflowKeys = acc.needsOverflowTopicPass();
  if (overflowKeys) {
    acc.startOverflowPass(overflowKeys);
    acc.addOverflowBatch(entries);
  }
  return acc.finish();
}
