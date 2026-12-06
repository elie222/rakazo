import { containsSecret } from "@rakazo/core";
import { ROUTINE_ITEM_BATCH_SIZE, readRoutineItems } from "@rakazo/db";
import { isSubagentToolExecution } from "../../runs/lifecycle/run-effects.js";
import type { ToolHandler } from "../../runs/tools/run-tool-gate.js";
import { routineItemsArgs } from "./routine-items.tool-definition.js";

export const runRoutineItemsTool: ToolHandler = async (ctx, call) => {
  const scope = ctx.tools.routineItems;
  if (!scope || isSubagentToolExecution(call.executionId)) {
    return call.finish({ error: "Item tracking is unavailable in this run." });
  }
  const parsed = routineItemsArgs.safeParse(call.args);
  if (!parsed.success) return call.finish({ error: "Provide valid routine item keys." });
  const input = parsed.data;
  const keys = input.operation === "check" ? input.keys : input.items.map(({ key }) => key);
  if (keys.some((key) => containsSecret(key, ctx.secrets))) {
    return call.finish({ error: "Use keys without secrets." });
  }
  if (input.operation === "check") {
    const items = await readRoutineItems(
      ctx.deps.prisma,
      scope,
      ctx.deps.now?.() ?? new Date(),
      keys,
    );
    return call.finish({ items });
  }
  const pending = new Map(ctx.state.routineItemNotes?.map((note) => [note.key, note]));
  for (const note of input.items) pending.set(note.key, note);
  if (pending.size > ROUTINE_ITEM_BATCH_SIZE) {
    return call.finish({ error: "This run has reached its item recording limit." });
  }
  ctx.state.routineItemNotes = [...pending.values()];
  return call.finish({ staged: input.items.length });
};
