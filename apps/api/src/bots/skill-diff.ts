import type { AgentSkillEdit } from "@rakazo/contracts";
import { diffLines } from "@rakazo/core";

type DiffLine = AgentSkillEdit["lines"][number];

const CONTEXT_LINES = 3;
const KINDS = { " ": "same", "-": "removed", "+": "added" } as const;

/** Every changed line and a few around each, with a gap where unchanged lines are left out. */
export function diffSkillLines(before: string | null, after: string | null): DiffLine[] {
  const lines = diffLines(before?.split("\n") ?? [], after?.split("\n") ?? []);
  const near = new Set<number>();
  lines.forEach((line, index) => {
    if (line.sign === " ") return;
    for (let i = index - CONTEXT_LINES; i <= index + CONTEXT_LINES; i++) near.add(i);
  });
  const kept: DiffLine[] = [];
  for (const [index, line] of lines.entries()) {
    if (near.has(index)) kept.push({ kind: KINDS[line.sign], text: line.text });
    else if (kept.at(-1)?.kind !== "gap") kept.push({ kind: "gap", text: "" });
  }
  return kept;
}
