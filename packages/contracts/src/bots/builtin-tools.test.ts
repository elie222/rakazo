import { describe, expect, it } from "vitest";
import {
  BUILTIN_TOOL_NAMES,
  DisabledBuiltinToolsSchema,
  disabledBuiltinToolSet,
} from "./builtin-tools.js";

describe("merged built-in tool names", () => {
  it("accepts only current built-in names", () => {
    expect(disabledBuiltinToolSet(["skill_manage", "shell"])).toEqual(
      new Set(["skill_manage", "shell"]),
    );
    expect(disabledBuiltinToolSet(["skill_create", "skill_update"])).toEqual(new Set());
    expect(DisabledBuiltinToolsSchema.safeParse(["skill_create"]).success).toBe(false);
    expect(DisabledBuiltinToolsSchema.safeParse(["toString"]).success).toBe(false);
    expect(
      DisabledBuiltinToolsSchema.parse([...BUILTIN_TOOL_NAMES, ...BUILTIN_TOOL_NAMES]),
    ).toHaveLength(BUILTIN_TOOL_NAMES.length);
  });
});
