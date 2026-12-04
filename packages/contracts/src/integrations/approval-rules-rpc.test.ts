import { expect, it } from "vitest";
import { appContract } from "../rpc/app-contract.js";
import { connectionToolRuleValue } from "./approvals.js";

it("accepts explicit ask rules and trims their target", () => {
  const schema = appContract.approvalRules.set["~orpc"].inputSchema;
  if (!schema) throw new Error("missing input schema");
  const rule = {
    scope: "account",
    effect: "require_approval",
    matchKind: "tool",
    matchValue: " write_file ",
  };
  expect(schema.parse(rule).matchValue).toBe("write_file");
  expect(schema.safeParse({ ...rule, matchValue: " " }).success).toBe(false);
  expect(schema.safeParse({ ...rule, matchKind: "category" }).success).toBe(false);
});

it("preserves the expected Space target and exact connection action when saving a scoped rule", () => {
  const schema = appContract.approvalRules.set["~orpc"].inputSchema!;
  const rule = {
    scope: "space",
    expectedTarget: { scope: "space", spaceId: "space-1" },
    effect: "always_allow",
    matchKind: "connection_tool",
    matchValue: connectionToolRuleValue({
      connectionId: "connection-1",
      path: "tools.notes.renameNote",
      connectionName: "Notes",
      connectionRevision: 2,
    }),
  };
  expect(schema.parse(rule)).toEqual(rule);
  expect(schema.safeParse({ ...rule, matchValue: "not-a-scoped-action" }).success).toBe(false);
});
