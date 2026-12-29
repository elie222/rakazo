import { describe, expect, it } from "vitest";
import { oidcGroupAllowed, oidcGroupIsAdmin, oidcGroups } from "./oidc.js";

describe("OIDC group claim helpers", () => {
  it("reads string arrays or a single string from the configured claim", () => {
    expect(oidcGroups({ groups: ["admins", " staff ", "", 42] })).toEqual(["admins", "staff"]);
    expect(oidcGroups({ roles: "engineering" }, "roles")).toEqual(["engineering"]);
    expect(oidcGroups({ roles: "   " }, "roles")).toEqual([]);
    expect(oidcGroups({})).toEqual([]);
  });

  it("allows sign-in when no allowlist is set or when a group matches", () => {
    expect(oidcGroupAllowed([], undefined)).toBe(true);
    expect(oidcGroupAllowed([], [])).toBe(true);
    expect(oidcGroupAllowed(["staff"], ["staff", "admins"])).toBe(true);
    expect(oidcGroupAllowed(["guests"], ["staff", "admins"])).toBe(false);
    expect(oidcGroupAllowed(["Admins"], ["admins"])).toBe(false);
  });

  it("checks admin group membership strictly", () => {
    expect(oidcGroupIsAdmin(["admins"], undefined)).toBe(false);
    expect(oidcGroupIsAdmin(["admins"], [])).toBe(false);
    expect(oidcGroupIsAdmin(["staff", "admins"], ["admins"])).toBe(true);
    expect(oidcGroupIsAdmin(["staff"], ["admins"])).toBe(false);
  });
});
