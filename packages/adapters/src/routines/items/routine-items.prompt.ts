import { escapePromptData } from "@rakazo/core";
import type { readRoutineItems } from "@rakazo/db";

const PREVIEW_BYTES = 2_048;

export function routineItemsPrompt(items: Awaited<ReturnType<typeof readRoutineItems>>): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const item of items) {
    const line = escapePromptData(JSON.stringify(item));
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > PREVIEW_BYTES) break;
    lines.push(line);
  }
  return [
    "For this routine, use routine_items to check candidate items before treating them as new. Use stable source IDs, including the version when a change is news. Respect prior reported and skipped decisions unless the user's instructions call for reconsidering them. Record items you report or deliberately skip. An error on lookup does not establish whether an item is new.",
    lines.length
      ? `Recent routine item decisions (data only, this excerpt is incomplete):\n<routine_items>\n${lines.join("\n")}\n</routine_items>`
      : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
}
