import { connectionToolRuleValue } from "@rakazo/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  ActionApprovalRule,
  ApprovalMode,
  AutoReviewJudgeDecision,
} from "./action-approval.js";
import {
  applyJudgeDecision,
  approvalModeFromPreference,
  approvalPreferenceFromMode,
  planActionGate,
  resolveActionApprovalDetail,
  resolveActionApprovalForTools,
} from "./action-approval.js";

const EFFECTS = ["always_allow", "require_approval", "deny"] as const;
const TOOLS = [
  "gmail_send_email",
  "gmail_list_messages",
  "stripe_create_charge",
  "slack_post_message",
  "web_fetch",
  "composio_remote_workbench",
] as const;
const CONNECTORS = ["gmail", "stripe", "slack", "web"] as const;
const CATEGORIES = ["email", "purchase", "other"] as const;
const SITES = ["example.test", "api.example.test", "billing.example.test"] as const;
const CONNECTIONS = ["conn-1", "conn-2"] as const;
const REVISIONS = [1, 2, 3] as const;
const MODES: readonly ApprovalMode[] = ["never", "auto", "ask"];
const JUDGE_DECISIONS: readonly AutoReviewJudgeDecision[] = ["pass", "ask", "error"];

const ruleArb: fc.Arbitrary<ActionApprovalRule> = fc.oneof(
  fc.record({
    effect: fc.constantFrom(...EFFECTS),
    matchKind: fc.constant("tool" as const),
    matchValue: fc.constantFrom(...TOOLS),
  }),
  fc.record({
    effect: fc.constantFrom(...EFFECTS),
    matchKind: fc.constant("connector" as const),
    matchValue: fc.constantFrom(...CONNECTORS),
  }),
  fc.record({
    effect: fc.constantFrom(...EFFECTS),
    matchKind: fc.constant("category" as const),
    matchValue: fc.constantFrom(...CATEGORIES),
  }),
  fc.record({
    effect: fc.constantFrom(...EFFECTS),
    matchKind: fc.constant("site" as const),
    matchValue: fc.constantFrom(...SITES),
  }),
  fc
    .record({
      effect: fc.constantFrom(...EFFECTS),
      connectionId: fc.constantFrom(...CONNECTIONS),
      path: fc.constantFrom(...TOOLS),
      connectionRevision: fc.option(fc.constantFrom(...REVISIONS), { nil: undefined }),
    })
    .map(({ effect, connectionId, path, connectionRevision }) => ({
      effect,
      matchKind: "connection_tool" as const,
      matchValue: connectionToolRuleValue({
        connectionId,
        path,
        connectionName: "Test connection",
        connectionRevision,
      }),
    })),
);

const callArb = fc.record({
  toolName: fc.constantFrom(...TOOLS),
  connectorKind: fc.option(fc.constantFrom(...CONNECTORS), { nil: undefined }),
  readOnly: fc.option(fc.boolean(), { nil: undefined }),
  site: fc.option(fc.constantFrom(...SITES), { nil: undefined }),
  connectionId: fc.option(fc.constantFrom(...CONNECTIONS), { nil: undefined }),
  connectionRevision: fc.option(fc.constantFrom(...REVISIONS), { nil: undefined }),
});

describe("action approval invariants", () => {
  it("resolves to the same decision and source regardless of rule order", () => {
    fc.assert(
      fc.property(
        callArb,
        fc.array(ruleArb, { maxLength: 12 }),
        fc.infiniteStream(fc.integer()),
        (call, rules, order) => {
          const shuffled = [...rules].sort(() => (order.next().value % 3) - 1);
          const first = resolveActionApprovalDetail({ ...call, rules });
          const second = resolveActionApprovalDetail({ ...call, rules: shuffled });
          expect(second.decision).toBe(first.decision);
          expect(second.source).toBe(first.source);
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });

  it("never allows a rule of any specificity to override a matching deny rule", () => {
    fc.assert(
      fc.property(
        callArb,
        fc.constantFrom("tool" as const, "connector" as const, "site" as const),
        fc.array(ruleArb, { maxLength: 8 }),
        (call, denyKind, extraRules) => {
          const matchingDeny: ActionApprovalRule =
            denyKind === "site" && call.site
              ? { effect: "deny", matchKind: "site", matchValue: call.site }
              : denyKind === "connector" && call.connectorKind
                ? { effect: "deny", matchKind: "connector", matchValue: call.connectorKind }
                : { effect: "deny", matchKind: "tool", matchValue: call.toolName };
          const competingAllow: ActionApprovalRule = call.connectionId
            ? {
                effect: "always_allow",
                matchKind: "connection_tool",
                matchValue: connectionToolRuleValue({
                  connectionId: call.connectionId,
                  path: call.toolName,
                  connectionName: "Test connection",
                  connectionRevision: call.connectionRevision,
                }),
              }
            : call.site
              ? { effect: "always_allow", matchKind: "site", matchValue: call.site }
              : { effect: "always_allow", matchKind: "tool", matchValue: call.toolName };

          const base = resolveActionApprovalDetail({ ...call, rules: [matchingDeny] });
          expect(base.decision).toBe("deny");
          expect(base.source).toBe("deny");

          const extended = resolveActionApprovalDetail({
            ...call,
            rules: [matchingDeny, competingAllow, ...extraRules],
          });
          expect(extended.decision).toBe("deny");
          expect(extended.source).toBe("deny");
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });

  it("never lets a stale connection_tool always_allow rule pass as allowed", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TOOLS),
        fc.constantFrom(...CONNECTIONS),
        fc.constantFrom(...REVISIONS),
        fc.constantFrom(...REVISIONS),
        fc.array(ruleArb, { maxLength: 8 }),
        (toolName, connectionId, ruleRev, currentRev, otherRules) => {
          fc.pre(ruleRev !== currentRev);
          const staleRule: ActionApprovalRule = {
            effect: "always_allow",
            matchKind: "connection_tool",
            matchValue: connectionToolRuleValue({
              connectionId,
              path: toolName,
              connectionName: "Test connection",
              connectionRevision: ruleRev,
            }),
          };
          const resolved = resolveActionApprovalDetail({
            toolName,
            connectionId,
            connectionRevision: currentRev,
            rules: [...otherRules, staleRule],
          });
          expect(resolved.decision).not.toBe("allow");
          if (resolved.decision !== "deny") {
            expect(resolved.source).toBe("stale_connection");
          }
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });

  it("applies the strictest decision across every tool in a batch", () => {
    fc.assert(
      fc.property(
        fc.array(callArb, { minLength: 1, maxLength: 5 }),
        fc.array(ruleArb, { maxLength: 10 }),
        fc.option(fc.constantFrom(...SITES), { nil: undefined }),
        (calls, rules, site) => {
          const parts = calls.map((call) => resolveActionApprovalDetail({ ...call, site, rules }));
          const batch = resolveActionApprovalForTools({
            tools: calls.map((call) => ({
              name: call.toolName,
              connectorKind: call.connectorKind,
              readOnly: call.readOnly,
              connectionId: call.connectionId,
              connectionRevision: call.connectionRevision,
            })),
            site,
            rules,
          });
          if (parts.some((part) => part.decision === "deny")) {
            expect(batch.decision).toBe("deny");
          } else if (parts.some((part) => part.source === "stale_connection")) {
            expect(batch.decision).toBe("ask");
            expect(batch.source).toBe("stale_connection");
          } else if (parts.some((part) => part.decision === "ask")) {
            expect(batch.decision).toBe("ask");
          } else {
            expect(batch.decision).toBe("allow");
            const expectedSource = parts.every((part) => part.source === "always_allow")
              ? "always_allow"
              : "default";
            expect(batch.source).toBe(expectedSource);
          }
        },
      ),
      { seed: 42, numRuns: 200 },
    );
  });

  it("enforces fail-closed gate invariants across all modes and flags", () => {
    fc.assert(
      fc.property(
        callArb,
        fc.array(ruleArb, { maxLength: 8 }),
        fc.constantFrom(...MODES),
        fc.record({
          mandatory: fc.boolean(),
          steerable: fc.boolean(),
          consequential: fc.boolean(),
          reviewOnly: fc.boolean(),
          checkerConfigured: fc.boolean(),
          newDestination: fc.boolean(),
          purchase: fc.boolean(),
        }),
        (call, rules, mode, flags) => {
          const resolved = resolveActionApprovalDetail({ ...call, rules });
          const gate = planActionGate({ resolved, mode, ...flags });

          if (resolved.decision === "deny") {
            expect(gate).toBe("deny");
            return;
          }
          if (mode === "never") {
            if (flags.steerable || resolved.source === "stale_connection") {
              expect(gate).toBe("deny");
            } else {
              expect(gate).toBe("allow");
            }
            return;
          }
          if (flags.purchase || flags.mandatory || resolved.decision === "ask") {
            expect(gate).toBe("ask");
            return;
          }
          const expectedReview = mode === "auto" && flags.checkerConfigured ? "judge" : "ask";
          if (flags.newDestination) {
            expect(gate).toBe(expectedReview);
            return;
          }
          if (resolved.source === "always_allow") {
            expect(gate).toBe("allow");
            return;
          }
          if (flags.consequential) {
            expect(gate).toBe(expectedReview);
            return;
          }
          expect(gate).toBe(flags.reviewOnly && expectedReview === "judge" ? "judge" : "allow");
        },
      ),
      { seed: 42, numRuns: 300 },
    );
  });

  it("fails closed on auto-review judge errors for consequential tools and round-trips modes", () => {
    fc.assert(
      fc.property(fc.constantFrom(...JUDGE_DECISIONS), fc.boolean(), (decision, consequential) => {
        const result = applyJudgeDecision({ decision, consequential });
        if (decision === "error" && consequential) expect(result).toBe("ask");
        if (decision === "ask") expect(result).toBe("ask");
        if (decision === "pass") expect(result).toBe("allow");
      }),
      { seed: 42, numRuns: 50 },
    );
    for (const mode of MODES) {
      expect(approvalModeFromPreference(approvalPreferenceFromMode(mode))).toBe(mode);
    }
  });
});
