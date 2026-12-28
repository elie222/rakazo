import type { AdapterContext } from "@rakazo/adapter-kit";
import { byteLength } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { resolveDeploymentEmbedding } from "../models/deployment-model.js";
import type { MemoryPromptDocument } from "./memory-context.prompt.js";
import { withoutStamp } from "./memory-expiry.js";

const maxMatches = 5;
const strongSimilarity = 0.4;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function memoryQueryTokens(query: string): string[] {
  const tokens: string[] = [];
  const runs =
    query
      .toLowerCase()
      .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}]+/gu) ?? [];
  for (const run of runs) {
    const chars = CJK_CHAR.test(run) ? Array.from(run) : [run];
    if (chars.length === 1) tokens.push(run);
    for (let i = 1; i < chars.length; i += 1) tokens.push(chars[i - 1]! + chars[i]!);
  }
  return [...new Set(tokens)];
}

// Weight rare terms more heavily. Keep the source order as a recency tiebreaker.
export function rankedMatches<T extends { fact: string }>(rows: T[], query: string) {
  const terms = new Set(memoryQueryTokens(query));
  const frequency = new Map<string, number>();
  const matching = rows.map((row, index) => {
    const hits = memoryQueryTokens(row.fact).filter((term) => terms.has(term));
    for (const term of hits) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return { row, index, hits };
  });
  return matching
    .map(({ row, index, hits }) => ({
      row,
      index,
      score: hits.reduce((sum, term) => sum + 1 / frequency.get(term)!, 0),
    }))
    .sort((a, b) => b.score - a.score || b.index - a.index);
}

function semanticMatches(scores: number[]) {
  const ranked = scores
    .map((score, index) => ({ score, index }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return [];
  if (best.score >= strongSimilarity)
    return ranked.filter(({ score }) => score >= strongSimilarity);

  // Similarity scales vary across languages and encoders. Below the usual cutoff,
  // surface one tentative lead only when it stands out from the other candidates.
  const runnerUp = ranked[1];
  if (!runnerUp) return [best];
  const last = Math.min(ranked.length, maxMatches) - 1;
  const averageGap = last > 1 ? (best.score - ranked[last]!.score) / last : 0;
  return best.score - runnerUp.score > averageGap ? [best] : [];
}

export async function searchMemoryNotes(
  documents: MemoryPromptDocument[],
  query: string,
  hide: (text: string) => string,
  context: Pick<AdapterContext, "spaceId" | "botId" | "userId" | "signal">,
  transport?: typeof fetch,
  indexed: readonly string[] = [],
) {
  const rows = documents.flatMap(({ scope, content, path }) =>
    hide(content)
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => ({ scope, path, fact: withoutStamp(line), line })),
  );
  const lexical = rankedMatches(rows, query).filter((hit) => hit.score > 0);
  // Reciprocal rank fusion preserves exact codes alongside matches by meaning.
  const ranks = new Map(lexical.map((hit, i) => [hit.index, 1 / (10 + i)]));
  let weakMatch: number | undefined;
  if (rows.length) {
    try {
      const connection = resolveDeploymentEmbedding();
      if (connection) {
        const { memorySimilarities } = await import(
          "../providers/model/openai-compatible/memory-embeddings.js"
        );
        const scores = await memorySimilarities(
          connection,
          rows.map((row) => row.fact),
          query,
          context,
          transport,
        );
        semanticMatches(scores).forEach(({ index, score }, i) => {
          if (score < strongSimilarity && !ranks.has(index)) weakMatch = index;
          ranks.set(index, (ranks.get(index) ?? 0) + 1 / (10 + i));
        });
      }
    } catch {
      context.signal?.throwIfAborted();
      getLogger().warn("Memory embeddings unavailable, using keyword search");
    }
  }
  // Only rank current, visible lines. A provider copy can be stale or paraphrased.
  if (indexed.length) {
    rows.forEach(({ fact }, index) => {
      const rank = indexed.indexOf(fact);
      if (rank >= 0) ranks.set(index, (ranks.get(index) ?? 0) + 1 / (10 + rank));
    });
  }
  const matches = [...ranks]
    .map(([index, score]) => ({ index, score, row: rows[index]! }))
    .sort((a, b) => b.score - a.score);
  return matches.slice(0, maxMatches).map(({ row, index }) => ({
    ...(index === weakMatch && { weakMatch: true }),
    scope: row.scope,
    path: hide(row.path),
    memory: Array.from(row.line).slice(0, 500).join(""),
  }));
}

/**
 * Select complete bot-written entries. Handwritten lines (including headings)
 * keep their place. Rare matches such as a project name outrank common terms.
 */
export function selectMemoryLines(
  text: string,
  query: string,
  budget: number,
  measure = byteLength,
): string {
  if (measure(text) <= budget) return text;
  const lines = text.split("\n");
  const candidates = [];
  // Keep the opening profile stable across unrelated requests. The extra unit
  // accounts for the last line having no separator after it.
  let opening = Math.floor(budget / 4);
  let remaining = budget + 1;
  for (const [index, line] of lines.entries()) {
    const fact = withoutStamp(line);
    const size = measure(line) + 1;
    opening -= size;
    if (fact === line || opening >= 0) {
      remaining -= size;
      continue;
    }
    candidates.push({ index, size, fact });
  }
  // Never hide all new notes behind a large, manually maintained index.
  // Unstamped content still counts against the overall prompt budget.
  if (!candidates.length) return text;
  remaining = Math.max(remaining, Math.floor(budget / 4));
  const ranked = rankedMatches(candidates, query.slice(0, budget));
  const omitted = new Set<number>();
  for (const {
    row: { index, size },
  } of ranked) {
    if (size <= remaining) remaining -= size;
    else omitted.add(index);
  }
  return lines.filter((_, index) => !omitted.has(index)).join("\n");
}
