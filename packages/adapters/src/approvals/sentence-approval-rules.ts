export type SentenceApprovalMode = "always_ask" | "allow_without_asking";

export interface SentenceApprovalRule {
  id: string;
  mode: SentenceApprovalMode;
  sentence: string;
  enabled: boolean;
  /**
   * For `"allow_without_asking"` rules, the concrete tool names the user explicitly
   * confirmed when saving the rule. Unconfirmed tools still ask.
   */
  confirmedToolNames?: readonly string[];
}

export type HardApprovalDecision = "block" | "always_ask" | "none";

export interface EvaluateSentenceApprovalInput {
  toolName: string;
  hardDecision: HardApprovalDecision;
  rules: readonly SentenceApprovalRule[];
  /** Rule IDs matched by the judge for `"always_ask"` sentences (when used). */
  matchedAskRuleIds?: readonly string[];
  /** True when the judge is uncertain on an `"always_ask"` rule; fails safe to asking. */
  uncertainOnAskRuleId?: string;
}

export type SentenceApprovalOutcome = {
  decision: "block" | "ask" | "allow";
  source: "hard_block" | "hard_always_ask" | "sentence_ask" | "sentence_allow" | "default_ask";
  ruleId?: string;
  ruleSentence?: string;
};

/**
 * Evaluate plain-sentence approval rules with safe precedence (#7396):
 * 1. Hard rules (`block`, `always_ask`) always win over sentence rules.
 * 2. Enabled `"always_ask"` sentences escalate to `"ask"` (including when uncertain).
 * 3. Enabled `"allow_without_asking"` sentences apply only to explicitly confirmed tool names.
 * 4. Otherwise default to `"ask"`.
 */
export function evaluateSentenceApprovalRules(
  input: EvaluateSentenceApprovalInput,
): SentenceApprovalOutcome {
  if (input.hardDecision === "block") {
    return { decision: "block", source: "hard_block" };
  }
  if (input.hardDecision === "always_ask") {
    return { decision: "ask", source: "hard_always_ask" };
  }

  const enabled = input.rules.filter((rule) => rule.enabled && rule.sentence.trim().length > 0);
  const askMatches = new Set(input.matchedAskRuleIds ?? []);

  for (const rule of enabled) {
    if (rule.mode !== "always_ask") continue;
    if (askMatches.has(rule.id) || input.uncertainOnAskRuleId === rule.id) {
      return {
        decision: "ask",
        source: "sentence_ask",
        ruleId: rule.id,
        ruleSentence: rule.sentence.trim(),
      };
    }
  }

  for (const rule of enabled) {
    if (rule.mode !== "allow_without_asking") continue;
    if (rule.confirmedToolNames?.includes(input.toolName)) {
      return {
        decision: "allow",
        source: "sentence_allow",
        ruleId: rule.id,
        ruleSentence: rule.sentence.trim(),
      };
    }
  }

  return { decision: "ask", source: "default_ask" };
}
