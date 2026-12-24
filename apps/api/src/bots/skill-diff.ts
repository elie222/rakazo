import type { AgentSkillEdit } from "@rakazo/contracts";

type DiffLine = AgentSkillEdit["lines"][number];

const CONTEXT_LINES = 3;
const MAX_LINES = 400;
/** Past this many comparisons the changed part is shown as wholly replaced. */
const MAX_CELLS = 1_000_000;

export function diffSkillLines(before: string | null, after: string | null): DiffLine[] {
  const a = before?.split("\n") ?? [];
  const b = after?.split("\n") ?? [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < Math.min(a.length, b.length) - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const end = a.length - tail;
  return compact([
    ...as("same", a.slice(0, head)),
    ...diffMiddle(a.slice(head, end), b.slice(head, b.length - tail)),
    ...as("same", a.slice(end)),
  ]);
}

function as(kind: DiffLine["kind"], lines: string[]): DiffLine[] {
  return lines.map((text) => ({ kind, text }));
}

/** Longest common subsequence, with removed lines before the ones that replace them. */
function diffMiddle(a: string[], b: string[]): DiffLine[] {
  if (a.length * b.length > MAX_CELLS) return [...as("removed", a), ...as("added", b)];
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i * width + j] =
        a[i] === b[j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: "same", text: a[i++]! });
      j++;
    } else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!)
      lines.push({ kind: "removed", text: a[i++]! });
    else lines.push({ kind: "added", text: b[j++]! });
  }
  return [...lines, ...as("removed", a.slice(i)), ...as("added", b.slice(j))];
}

/** Keeps the changed lines and a few around each, with a gap where lines are left out. */
function compact(lines: DiffLine[]): DiffLine[] {
  const near = new Set<number>();
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let i = index - CONTEXT_LINES; i <= index + CONTEXT_LINES; i++) near.add(i);
  });
  const kept: DiffLine[] = [];
  for (const [index, line] of lines.entries()) {
    if (near.has(index) && kept.length < MAX_LINES) kept.push(line);
    else if (kept.at(-1)?.kind !== "gap") kept.push({ kind: "gap", text: "" });
  }
  return kept;
}
