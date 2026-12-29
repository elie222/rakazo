import type { AdapterContext, AgentRunRequest, DecisionProvider } from "@rakazo/adapter-kit";
import { deadlineSignal, escapePromptData, redactSecrets, sliceWellFormed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { redactKeptToolText } from "../integrations/connector-safety.js";
import { isSecretTool } from "../runs/turn/tool-completion-audit.js";
import type { MemoryPromptDocument } from "./memory-context.prompt.js";
import { formatLiveDurableMemory } from "./memory-context.prompt.js";
import { withoutStamp } from "./memory-expiry.js";
import { memoryQueryTokens } from "./memory-query.js";

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const MAX_LIVE_INJECTIONS = 3;
const MAX_DECISION_CALLS = 8;
const MAX_DECISION_CANDIDATES = 100;
const MIN_DECISION_TOOL_CHARS = 48;
const MAX_INLINE_CONTEXT_NOTES = 30;
const DECISION_TIMEOUT_MS = 3_000;

interface NativeLiveDecisionConfig {
  provider: DecisionProvider;
  model: string;
  minConfidence: number;
  context: AdapterContext;
}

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
 * When a decision model is configured, selection runs asynchronously in parallel
 * with subsequent model turns without blocking; otherwise falls back to local lexical matching. */
export function nativeLiveMemory(
  documents: readonly MemoryPromptDocument[],
  inline: string,
  secrets: readonly string[],
  signal: AbortSignal,
  prompt = "",
  decision?: NativeLiveDecisionConfig,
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
  const inlineRows = rows.filter(({ line }) => inline.includes(escapePromptData(line)));
  const omittedRows = rows.filter(({ line }) => !inline.includes(escapePromptData(line)));
  const unseen = new Set(omittedRows.map(({ fact }) => fact));
  if (!unseen.size) return;

  const redactedPrompt = redactSecrets(sliceWellFormed(prompt, 2048), secrets);
  if (decision) {
    return decisionLiveMemory(
      omittedRows,
      inlineRows,
      unseen,
      redactedPrompt,
      secrets,
      signal,
      decision,
    );
  }

  const bankDf = new Map<string, number>();
  for (const row of rows) {
    for (const token of row.tokens) bankDf.set(token, (bankDf.get(token) ?? 0) + 1);
  }
  const promptTerms = expandedTerms(redactedPrompt);
  let remaining = MAX_LIVE_INJECTIONS;
  let scans = 32;
  let pending: string | undefined;
  function close() {
    remaining = 0;
    pending = undefined;
  }
  return {
    afterTools(tools) {
      if (!remaining || signal.aborted) return;
      // Only memory writes invalidate the snapshot; parallel recall_memory can still miss paraphrases.
      if (tools.some((t) => ["remember", "forget_memory"].includes(t.name))) return close();
      for (const tool of tools) {
        if (tool.failed || isSecretTool(tool.name) || tool.name === "recall_memory") continue;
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
      return formatLiveDurableMemory([memory]);
    },
    close,
  };
}

function decisionLiveMemory(
  omittedRows: readonly { line: string; fact: string; tokens: string[] }[],
  inlineRows: readonly { line: string; fact: string }[],
  unseen: Set<string>,
  redactedPrompt: string,
  secrets: readonly string[],
  signal: AbortSignal,
  decision: NativeLiveDecisionConfig,
): AgentRunRequest["liveMemory"] {
  const stop = new AbortController();
  const combinedSignal = AbortSignal.any([signal, stop.signal]);
  const alreadyInContext = inlineRows.slice(-MAX_INLINE_CONTEXT_NOTES);
  // The run can learn secrets while a decision waits behind an earlier call.
  const forDecision = (text: string, limit: number) =>
    sliceWellFormed(redactSecrets(text, secrets), limit);
  const ready: string[] = [];
  let remaining = MAX_LIVE_INJECTIONS;
  let calls = MAX_DECISION_CALLS;
  let chain = Promise.resolve();

  function close() {
    remaining = 0;
    calls = 0;
    ready.length = 0;
    stop.abort();
  }

  return {
    afterTools(tools) {
      if (!remaining || !calls || combinedSignal.aborted) return;
      if (tools.some((t) => ["remember", "forget_memory"].includes(t.name))) return close();
      const eligible = tools.filter(
        (t) => !t.failed && !isSecretTool(t.name) && t.name !== "recall_memory",
      );
      if (!eligible.length) return;
      const snapshots = eligible
        .map((t) => ({
          name: sliceWellFormed(redactSecrets(t.name, secrets), 128),
          result: sliceWellFormed(redactKeptToolText(t.text(), secrets), 2048).trim(),
        }))
        .filter((s) => s.result.length >= MIN_DECISION_TOOL_CHARS);
      if (!snapshots.length) return;
      calls--;

      // Run asynchronously in parallel with the next model turn — never block tool completion.
      chain = bestEffort(
        "native live memory selection",
        chain.then(async () => {
          if (!remaining || combinedSignal.aborted) return;
          const candidates = omittedRows
            .filter((row) => unseen.has(row.fact))
            .slice(-MAX_DECISION_CANDIDATES);
          if (!candidates.length) return;
          const criteria: Record<string, string> = {
            none: "No omitted note directly applies to this exact task, or already_in_context already covers or supersedes it.",
          };
          const byKey = new Map<string, { line: string; fact: string }>();
          candidates.forEach((row, index) => {
            const key = `n${index + 1}`;
            criteria[key] = forDecision(row.line, 300);
            byKey.set(key, row);
          });
          const res = await decision.provider.decide(
            {
              model: decision.model,
              state: {
                user_request: forDecision(redactedPrompt, 2048),
                already_in_context: alreadyInContext.map(({ line }) => forDecision(line, 240)),
                tools: snapshots.map(({ name, result }) => ({
                  name: forDecision(name, 128),
                  result: forDecision(result, 2048),
                })),
              },
              questions: {
                best_note: {
                  type: "choice",
                  instructions:
                    "Pick the single omitted durable memory note that directly applies to this exact task and is not already covered or superseded by already_in_context. If two omitted notes conflict, pick only the newer saved date. Ignore minor typos or nicknames. Pick none if no note applies or if a note is about an unrelated task for the same person.",
                  criteria,
                },
              },
            },
            { ...decision.context, signal: deadlineSignal(DECISION_TIMEOUT_MS, combinedSignal) },
          );
          if (!remaining || combinedSignal.aborted) return;
          const answer = res.answers.best_note;
          if (
            !answer ||
            answer.choice === "none" ||
            (answer.confidence ?? 0) < decision.minConfidence
          )
            return;
          const picked = byKey.get(answer.choice);
          if (!picked || !unseen.delete(picked.fact)) return;
          ready.push(picked.line);
          remaining--;
        }),
      );
    },
    take() {
      if (!ready.length || combinedSignal.aborted) return;
      const entries = ready
        .splice(0, MAX_LIVE_INJECTIONS)
        .map((line) => sliceWellFormed(redactSecrets(line, secrets), 500));
      return formatLiveDurableMemory(entries);
    },
    close,
  };
}
