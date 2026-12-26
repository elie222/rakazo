import type { AgentSkillEdit } from "@rakazo/contracts";
import { diffLines } from "@rakazo/core";

type DiffLine = AgentSkillEdit["lines"][number];

const CONTEXT_LINES = 3;
/** Per edit, so a history of large rewrites stays small enough for a phone to draw. */
const MAX_LINES = 200;
const KINDS = { " ": "same", "-": "removed", "+": "added" } as const;
const GAP: DiffLine = { kind: "gap", text: "" };

/** A missing or empty text has no lines, rather than one blank one. */
const splitLines = (text: string | null) => (text ? text.split(/\r?\n/) : []);

/** A whole text that comes or goes ends at its last line, not at a blank one after it. */
const wholeText = (text: string | null) => splitLines(text?.replace(/\r?\n$/, "") ?? null);

/** The changed lines and a few around each, with a gap where lines are left out. */
export function diffSkillLines(
  before: string | null,
  after: string | null,
): Pick<AgentSkillEdit, "lines" | "hiddenChanges"> {
  const lines =
    before && after
      ? diffLines(splitLines(before), splitLines(after))
      : diffLines(wholeText(before), wholeText(after));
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

/** Changed lines take the room first, removed ones at most half when both sides are long. */
function shorten(lines: DiffLine[]): Pick<AgentSkillEdit, "lines" | "hiddenChanges"> {
  const count = (kind: DiffLine["kind"]) => lines.filter((line) => line.kind === kind).length;
  const removed = Math.min(count("removed"), Math.max(MAX_LINES / 2, MAX_LINES - count("added")));
  const added = Math.min(count("added"), MAX_LINES - removed);
  const room = { removed, added, same: MAX_LINES - removed - added, gap: Infinity };
  const shown: DiffLine[] = [];
  for (const line of lines) {
    const next = room[line.kind]-- > 0 ? line : GAP;
    if (next.kind !== "gap" || shown.at(-1)?.kind !== "gap") shown.push(next);
  }
  return { lines: shown, hiddenChanges: count("removed") + count("added") - removed - added };
}
