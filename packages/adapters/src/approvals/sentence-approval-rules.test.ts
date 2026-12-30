import { describe, expect, it } from "vitest";
import type { SentenceApprovalRule } from "./sentence-approval-rules.js";
import { evaluateSentenceApprovalRules } from "./sentence-approval-rules.js";

const askExternalMail: SentenceApprovalRule = {
  id: "ask-1",
  mode: "always_ask",
  sentence: "Always ask before emailing anyone outside the company",
  enabled: true,
};

const allowReadOnly: SentenceApprovalRule = {
  id: "allow-1",
  mode: "allow_without_asking",
  sentence: "Don't ask for read-only lookups",
  enabled: true,
  confirmedToolNames: ["gmail_search", "drive_read"],
};

describe("evaluateSentenceApprovalRules", () => {
  it("always lets hard block and hard always_ask win over sentence allow rules", () => {
    expect(
      evaluateSentenceApprovalRules({
        toolName: "gmail_search",
        hardDecision: "block",
        rules: [allowReadOnly],
      }),
    ).toEqual({ decision: "block", source: "hard_block" });
    expect(
      evaluateSentenceApprovalRules({
        toolName: "gmail_search",
        hardDecision: "always_ask",
        rules: [allowReadOnly],
      }),
    ).toEqual({ decision: "ask", source: "hard_always_ask" });
  });

  it("escalates matched or uncertain always_ask sentence rules with attribution", () => {
    expect(
      evaluateSentenceApprovalRules({
        toolName: "gmail_send",
        hardDecision: "none",
        rules: [askExternalMail, allowReadOnly],
        matchedAskRuleIds: ["ask-1"],
      }),
    ).toEqual({
      decision: "ask",
      source: "sentence_ask",
      ruleId: "ask-1",
      ruleSentence: askExternalMail.sentence,
    });
    expect(
      evaluateSentenceApprovalRules({
        toolName: "gmail_search",
        hardDecision: "none",
        rules: [askExternalMail, allowReadOnly],
        uncertainOnAskRuleId: "ask-1",
      }),
    ).toEqual({
      decision: "ask",
      source: "sentence_ask",
      ruleId: "ask-1",
      ruleSentence: askExternalMail.sentence,
    });
  });

  it("auto-allows only confirmed tools and defaults unconfirmed tools to ask", () => {
    expect(
      evaluateSentenceApprovalRules({
        toolName: "gmail_search",
        hardDecision: "none",
        rules: [allowReadOnly],
      }),
    ).toEqual({
      decision: "allow",
      source: "sentence_allow",
      ruleId: "allow-1",
      ruleSentence: allowReadOnly.sentence,
    });
    expect(
      evaluateSentenceApprovalRules({
        toolName: "new_connector_search",
        hardDecision: "none",
        rules: [allowReadOnly],
      }),
    ).toEqual({ decision: "ask", source: "default_ask" });
  });
});
