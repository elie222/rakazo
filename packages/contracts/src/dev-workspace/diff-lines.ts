import type { DevFeedbackSide } from "./dev-workspace.js";

export interface DevDiffLine {
  side: DevFeedbackSide;
  lineNumber: number;
  text: string;
  raw: string;
}

export function parseDevDiffLines(patch: string): DevDiffLine[] {
  const lines = patch.split("\n");
  const result: DevDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number.parseInt(hunk[1]!, 10);
      newLine = Number.parseInt(hunk[2]!, 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      result.push({ side: "add", lineNumber: newLine, text: line.slice(1), raw: line });
      newLine += 1;
    } else if (line.startsWith("-")) {
      result.push({ side: "del", lineNumber: oldLine, text: line.slice(1), raw: line });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      result.push({ side: "context", lineNumber: newLine, text: line.slice(1), raw: line });
      oldLine += 1;
      newLine += 1;
    }
  }
  return result;
}
