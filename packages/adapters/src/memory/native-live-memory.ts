import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { escapePromptData, redactSecrets, sliceWellFormed } from "@rakazo/core";
import { isSecretTool } from "../runs/turn/tool-completion-audit.js";
import { formatRecalledMemory } from "../runtime/context/history-compaction.prompt.js";
import type { MemoryPromptDocument } from "./memory-context.prompt.js";
import { withoutStamp } from "./memory-expiry.js";
import { memoryQueryTokens } from "./memory-query.js";

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

// Function words and common note-opening directives that do not identify a specific entity or topic.
const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "if",
  "then",
  "else",
  "when",
  "while",
  "where",
  "for",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "as",
  "into",
  "out",
  "up",
  "down",
  "over",
  "under",
  "after",
  "before",
  "about",
  "through",
  "between",
  "during",
  "without",
  "within",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "has",
  "have",
  "had",
  "do",
  "does",
  "did",
  "don",
  "doesn",
  "didn",
  "will",
  "would",
  "should",
  "could",
  "can",
  "may",
  "might",
  "must",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "they",
  "them",
  "their",
  "we",
  "our",
  "you",
  "your",
  "i",
  "my",
  "me",
  "not",
  "no",
  "only",
  "just",
  "also",
  "very",
  "more",
  "most",
  "all",
  "any",
  "each",
  "every",
  "some",
  "other",
  "such",
  "always",
  "never",
  "instead",
  "please",
  "use",
  "using",
  "prefer",
  "avoid",
  "keep",
  "remember",
  "note",
]);

function stem(token: string): string {
  if (!/^[a-z]+$/.test(token)) return token;
  if (token.length > 4 && token.endsWith("es") && /[sxz]$/.test(token.slice(0, -2))) {
    return token.slice(0, -2);
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

function expandedTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const token of memoryQueryTokens(text)) {
    terms.add(token);
    terms.add(stem(token));
  }
  return terms;
}

function isContent(token: string): boolean {
  return !STOPWORDS.has(token) && (token.length > 1 || CJK_CHAR.test(token));
}

function matches(token: string, terms: ReadonlySet<string>): boolean {
  return terms.has(token) || terms.has(stem(token));
}

function isRelevantCandidate(
  tokens: readonly string[],
  rowCount: number,
  bankDf: ReadonlyMap<string, number>,
  toolTerms: ReadonlySet<string>,
  ctxTerms: ReadonlySet<string>,
  allTerms: ReadonlySet<string>,
): boolean {
  const lead = tokens[0];
  if (!lead) return false;
  const entityScoped = isContent(lead) && (rowCount < 4 || (bankDf.get(lead) ?? 0) * 2 <= rowCount);
  if (!entityScoped) return true;
  // An entity-scoped note must match both its opening subject and the current task/topic.
  if (!matches(lead, allTerms)) return false;
  if (
    tokens.some(
      (token) => isContent(token) && matches(token, ctxTerms) && !matches(token, toolTerms),
    )
  ) {
    return true;
  }
  let spans = 0;
  let inSpan = false;
  for (const token of tokens) {
    if (!isContent(token)) continue;
    const ubiquitous = rowCount >= 4 && (bankDf.get(token) ?? 0) * 2 > rowCount;
    if (!ubiquitous && matches(token, allTerms)) {
      if (!inSpan) {
        spans++;
        inSpan = true;
      }
    } else {
      inSpan = false;
    }
  }
  return spans >= 2;
}

/** Reuse only the access- and expiry-filtered snapshot loaded for this request.
 * Tool text is a local lookup key and never goes to an embedding service. */
export function nativeLiveMemory(
  documents: readonly MemoryPromptDocument[],
  inline: string,
  secrets: readonly string[],
  signal: AbortSignal,
  prompt = "",
): AgentRunRequest["liveMemory"] {
  const lines = new Set(
    documents.flatMap((doc) => redactSecrets(doc.content, secrets).split("\n")),
  );
  const rows = Array.from(lines)
    .filter((line) => line.trim())
    .map((line) => {
      const fact = withoutStamp(line);
      return { line, fact, tokens: memoryQueryTokens(fact) };
    });
  const unseen = new Set(
    rows.filter(({ line }) => !inline.includes(escapePromptData(line))).map(({ fact }) => fact),
  );
  if (!unseen.size) return;
  const bankDf = new Map<string, number>();
  for (const row of rows) {
    for (const token of row.tokens) bankDf.set(token, (bankDf.get(token) ?? 0) + 1);
  }
  const promptTerms = expandedTerms(redactSecrets(sliceWellFormed(prompt, 2048), secrets));
  let remaining = 3;
  let scans = 32;
  let pending: string | undefined;
  function close() {
    remaining = 0;
    pending = undefined;
  }
  return {
    afterTools(tools) {
      if (!remaining || signal.aborted) return;
      // The snapshot may be obsolete after a write. Explicit recall already supplied its results.
      if (tools.some((t) => ["remember", "forget_memory", "recall_memory"].includes(t.name)))
        return close();
      for (const tool of tools) {
        if (tool.failed || isSecretTool(tool.name)) continue;
        if (scans-- <= 0) return close();
        const query = redactSecrets(sliceWellFormed(tool.text(), 2048), secrets);
        const toolRaw = new Set(memoryQueryTokens(query));
        const toolTerms = expandedTerms(query);
        const ctxTerms = new Set(promptTerms);
        for (const token of expandedTerms(tool.name.replaceAll("_", " "))) ctxTerms.add(token);
        const allTerms = new Set([...toolTerms, ...ctxTerms]);

        const toolFreq = new Map<string, number>();
        const combinedFreq = new Map<string, number>();
        const matched = rows.map((row, index) => {
          const toolHits = row.tokens.filter((token) => toolRaw.has(token));
          const combinedHits = row.tokens.filter(
            (token) => isContent(token) && matches(token, allTerms),
          );
          for (const token of toolHits) toolFreq.set(token, (toolFreq.get(token) ?? 0) + 1);
          for (const token of combinedHits)
            combinedFreq.set(token, (combinedFreq.get(token) ?? 0) + 1);
          return { row, index, toolHits, combinedHits };
        });
        const [best, second] = matched
          .map(({ row, index, toolHits, combinedHits }) => ({
            row,
            index,
            toolScore: toolHits.reduce((sum, token) => sum + 1 / toolFreq.get(token)!, 0),
            score: combinedHits.reduce((sum, token) => sum + 1 / combinedFreq.get(token)!, 0),
          }))
          .sort((a, b) => b.score - a.score || b.index - a.index);
        // Require corroboration, new signal from the tool result, a clear lead, and topic/entity relevance.
        if (
          !best ||
          best.score <= 1 ||
          best.toolScore <= 0.5 ||
          best.score < 2 * (second?.score ?? 0) ||
          !isRelevantCandidate(
            best.row.tokens,
            rows.length,
            bankDf,
            toolTerms,
            ctxTerms,
            allTerms,
          ) ||
          !unseen.delete(best.row.fact)
        )
          continue;
        pending = best.row.line;
        remaining--;
        break;
      }
    },
    take() {
      if (!pending || signal.aborted) return;
      const memory = sliceWellFormed(redactSecrets(pending, secrets), 500);
      pending = undefined;
      return formatRecalledMemory([{ memory }]);
    },
    close,
  };
}
