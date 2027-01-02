import { describe, expect, it } from "vitest";
import {
  allowedSpaceToolIds,
  canonicalSpaceToolKey,
  memberLimits,
  NO_SPACE_POLICY,
  SpacePolicySaveSchema,
  SpacePolicySchema,
  spaceToolAllowed,
  spaceToolKey,
} from "./space-policy.js";

describe("space tool keys", () => {
  it("names an app by its slug in any case, and other tools by their exact id", () => {
    expect(spaceToolKey("app", " GitHub ")).toBe("app:github");
    expect(spaceToolKey("mcp", "Server-1")).toBe("mcp:Server-1");
    expect(canonicalSpaceToolKey("app:GitHub")).toBe("app:github");
    expect(canonicalSpaceToolKey("mcp:Server-1")).toBe("mcp:Server-1");
  });

  it("allows every tool without a list, and only listed ones with one", () => {
    expect(spaceToolAllowed(null, [])).toBe(true);
    expect(spaceToolAllowed([], ["app:github"])).toBe(false);
    expect(spaceToolAllowed(["app:github"], ["app:github"])).toBe(true);
    // A tool not yet made has no key to allow.
    expect(spaceToolAllowed(["app:github"], [])).toBe(false);
  });

  it("splits the allowed ids of one kind for a database filter", () => {
    const allowed = ["app:github", "mcp:s1", "capability:i1", "mcp:s2"];
    expect(allowedSpaceToolIds(allowed, "mcp")).toEqual(["s1", "s2"]);
    expect(allowedSpaceToolIds(allowed, "capability")).toEqual(["i1"]);
  });

  it("refuses a key of an unknown kind", () => {
    expect(
      SpacePolicySchema.safeParse({ ...NO_SPACE_POLICY, allowedTools: ["vault:x"] }).success,
    ).toBe(false);
  });
});

describe("member limits", () => {
  const strict = {
    model: { provider: "openrouter", modelId: "model-a" },
    membersCreateBots: false,
    sharePagesWithSpace: false,
    allowedTools: [],
  };

  it("accepts a save from an older client that omits sharePagesWithSpace", () => {
    expect(
      SpacePolicySaveSchema.parse({
        model: null,
        membersCreateBots: false,
        allowedTools: null,
      }),
    ).toEqual({
      model: null,
      membersCreateBots: false,
      allowedTools: null,
    });
  });

  it("hold a member to every limit", () => {
    expect(memberLimits({ ...strict, canEdit: false })).toEqual({
      model: strict.model,
      botsLocked: true,
      toolsLimited: true,
    });
  });

  it("hold an owner only to the model", () => {
    expect(memberLimits({ ...strict, canEdit: true })).toEqual({
      model: strict.model,
      botsLocked: false,
      toolsLimited: false,
    });
  });

  it("are none while the policy is unknown", () => {
    expect(memberLimits(undefined)).toEqual({
      model: null,
      botsLocked: false,
      toolsLimited: false,
    });
  });
});
