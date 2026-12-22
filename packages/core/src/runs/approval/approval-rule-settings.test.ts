import { APPROVAL_RULES_CHANGED } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { appToolPermissionActions } from "./approval-rule-settings.js";

it("uses the displayed target for tool edits and refreshes only a stale target", async () => {
  const target = { scope: "space", spaceId: "space-a" } as const;
  const refetch = vi.fn(async () => {});
  const { save, onFailed } = appToolPermissionActions({
    data: {
      target,
      mode: "ask",
      rules: [
        {
          id: "rule",
          matchKind: "tool",
          matchValue: "Search",
          effect: "deny",
          createdAt: "2025-01-01",
        },
      ],
    },
    refetch,
  });
  const rpc = { set: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
  await save({ key: "search", permission: "default" }, rpc);
  await save({ key: "other", permission: "default" }, rpc);
  await save({ key: "other", permission: "deny" }, rpc);
  expect(rpc.remove).toHaveBeenCalledExactlyOnceWith({ id: "rule", expectedTarget: target });
  expect(rpc.set).toHaveBeenCalledExactlyOnceWith({
    matchKind: "tool",
    matchValue: "other",
    effect: "deny",
    expectedTarget: target,
  });
  await onFailed(new Error("offline"));
  expect(refetch).not.toHaveBeenCalled();
  await onFailed({ code: APPROVAL_RULES_CHANGED });
  expect(refetch).toHaveBeenCalledOnce();
});
