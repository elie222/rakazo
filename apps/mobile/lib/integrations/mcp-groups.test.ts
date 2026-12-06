import { describe, expect, it } from "vitest";
import { mcpGroupsRouteMissing } from "./mcp-group-route.js";

describe("mcpGroupsRouteMissing", () => {
  it("treats a bare 404 as a server that has no groups route", () => {
    expect(mcpGroupsRouteMissing(Object.assign(new Error("missing"), { status: 404 }))).toBe(true);
  });

  it("keeps an authenticated or coded failure", () => {
    expect(mcpGroupsRouteMissing(Object.assign(new Error("no"), { status: 401 }))).toBe(false);
    expect(
      mcpGroupsRouteMissing(Object.assign(new Error("no"), { status: 404, code: "NOT_FOUND" })),
    ).toBe(false);
    expect(mcpGroupsRouteMissing(new Error("network"))).toBe(false);
  });
});
