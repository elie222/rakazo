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
