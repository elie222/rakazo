import type { AgentSkillEdit } from "@rakazo/contracts";
import { diffLines } from "@rakazo/core";

type DiffLine = AgentSkillEdit["lines"][number];

const CONTEXT_LINES = 3;
/** Per edit, so a history of large rewrites stays small enough for a phone to draw. */
const MAX_LINES = 200;
const KINDS = { " ": "same", "-": "removed", "+": "added" } as const;
const GAP: DiffLine = { kind: "gap", text: "" };

/** The changed lines and a few around each, with a gap where lines are left out. */
export function diffSkillLines(
  before: string | null,
  after: string | null,
): Pick<AgentSkillEdit, "lines" | "hiddenChanges"> {
  const lines = diffLines(before?.split(/\r?\n/) ?? [], after?.split(/\r?\n/) ?? []);
  const near = new Set<number>();
  lines.forEach((line, index) => {
    if (line.sign === " ") return;
    for (let i = index - CONTEXT_LINES; i <= index + CONTEXT_LINES; i++) near.add(i);
  });
  const kept: DiffLine[] = [];
  for (const [index, line] of lines.entries()) {
    if (near.has(index)) kept.push({ kind: KINDS[line.sign], text: line.text });
    else if (kept.at(-1)?.kind !== "gap") kept.push(GAP);
  }
  return shorten(kept);
}

/** Removed lines get at most half when there is more to show, so they never crowd out new text. */
function shorten(lines: DiffLine[]): Pick<AgentSkillEdit, "lines" | "hiddenChanges"> {
  const removed = lines.filter((line) => line.kind === "removed").length;
  let removedRoom = Math.max(MAX_LINES / 2, MAX_LINES - (lines.length - removed));
  let otherRoom = MAX_LINES - Math.min(removed, removedRoom);
  const shown: DiffLine[] = [];
  let hiddenChanges = 0;
  for (const line of lines) {
    const fits = line.kind === "removed" ? removedRoom-- > 0 : otherRoom-- > 0;
    if (!fits && (line.kind === "removed" || line.kind === "added")) hiddenChanges++;
    const next = fits ? line : GAP;
    if (next.kind !== "gap" || shown.at(-1)?.kind !== "gap") shown.push(next);
  }
  return { lines: shown, hiddenChanges };
}
