import { describe, expect, it } from "vitest";
import {
  BUILTIN_TOOL_NAMES,
  DisabledBuiltinToolsSchema,
  disabledBuiltinToolSet,
  storedDisabledBuiltinTools,
  withRetiredBuiltinToolNames,
} from "./builtin-tools.js";

describe("merged built-in tool names", () => {
  it("accepts only current built-in names", () => {
    expect(disabledBuiltinToolSet(["skill_manage", "shell"])).toEqual(
      new Set(["skill_manage", "shell"]),
    );
    // A bot that turned the retired writes off keeps them off across the merge.
    expect(disabledBuiltinToolSet(["skill_create", "skill_update"])).toEqual(
      new Set(["skill_manage"]),
    );
    expect(DisabledBuiltinToolsSchema.parse(["skill_create", "skill_manage"])).toEqual([
      "skill_manage",
    ]);
    expect(DisabledBuiltinToolsSchema.safeParse(["toString"]).success).toBe(false);
    expect(DisabledBuiltinToolsSchema.parse(["skill_manage", "skill_manage"])).toEqual([
      "skill_manage",
    ]);
    expect(DisabledBuiltinToolsSchema.parse([...BUILTIN_TOOL_NAMES])).toHaveLength(
      BUILTIN_TOOL_NAMES.length,
    );
  });
});

describe("stored disabled tools", () => {
  it("keeps the retired names beside skill_manage for the release still running", () => {
    expect(withRetiredBuiltinToolNames(["skill_manage", "web_fetch"]).sort()).toEqual([
      "skill_create",
      "skill_manage",
      "skill_update",
      "web_fetch",
    ]);
    expect(withRetiredBuiltinToolNames(["web_fetch"])).toEqual(["web_fetch"]);
  });

  it("reads only the retired names as aliases", () => {
    expect(storedDisabledBuiltinTools(["skill_create", "constructor"])).toEqual([
      "skill_manage",
      "constructor",
    ]);
  });
});
