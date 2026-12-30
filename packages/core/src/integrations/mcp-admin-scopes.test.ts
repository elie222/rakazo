import { describe, expect, it } from "vitest";
import { canUseMcpTool, normalizeMcpAccessScopes } from "./mcp-admin-scopes.js";

describe("mcp admin access scopes", () => {
  it("defaults empty or unknown scope lists to least-privilege tasks access", () => {
    expect(normalizeMcpAccessScopes(undefined)).toEqual(["tasks"]);
    expect(normalizeMcpAccessScopes([])).toEqual(["tasks"]);
    expect(normalizeMcpAccessScopes(["invalid:scope"])).toEqual(["tasks"]);
    expect(
      normalizeMcpAccessScopes(["manage:bots", " manage:bots ", "manage:skills", "unknown"]),
    ).toEqual(["manage:bots", "manage:skills"]);
  });

  it("gates remote admin tools by explicit scope and denies unknown tools", () => {
    expect(canUseMcpTool(undefined, "list_bots")).toBe(true);
    expect(canUseMcpTool(undefined, "update_bot")).toBe(false);
    expect(canUseMcpTool(["manage:bots"], "update_bot")).toBe(true);
    expect(canUseMcpTool(["manage:bots"], "list_bots")).toBe(false);
    expect(canUseMcpTool(["tasks", "manage:routines"], "create_routine")).toBe(true);
    expect(canUseMcpTool(["manage:bots", "manage:skills"], "delete_billing")).toBe(false);
  });
});
