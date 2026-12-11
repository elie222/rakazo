type DiffLine =
  | { kind: "context"; text: string }
  | { kind: "added"; text: string }
  | { kind: "removed"; text: string }
  | { kind: "hunk"; text: string };

type DiffFile = {
  path: string;
  additions: number;
  deletions: number;
  lines: DiffLine[];
};

const DIFF_EXTENSION_RE = /\.(diff|patch)(\.txt)?$/i;
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

function stripDiffPrefix(raw: string): string {
  const trimmed = raw.trim().replace(/\t.*$/, "");
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) return trimmed.slice(2);
  return trimmed;
}

/**
 * Parses a unified or `git diff` patch into per-file sections. Returns null when the text
 * is not a recognizable diff so plain text files fall back to normal text rendering.
 */
export function parseUnifiedDiff(text: string, filename?: string): DiffFile[] | null {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const hasGitHeader = lines.some((line) => line.startsWith("diff --git "));
  const hasHunk = lines.some((line) => HUNK_HEADER_RE.test(line));
  if (!hasHunk && !(hasGitHeader && filename && DIFF_EXTENSION_RE.test(filename))) {
    return null;
  }

  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let inHunk = false;
  let oldPath: string | null = null;

  const ensureFile = (path: string): DiffFile => {
    const file: DiffFile = { path, additions: 0, deletions: 0, lines: [] };
    files.push(file);
    inHunk = false;
    return file;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      oldPath = match?.[1] ?? null;
      current = ensureFile(match?.[2] ?? line.slice("diff --git ".length));
      continue;
    }

    if (line.startsWith("--- ")) {
      const nextOld = stripDiffPrefix(line.slice(4));
      oldPath = nextOld === "/dev/null" ? null : nextOld;
      if (!current) current = ensureFile(oldPath ?? filename ?? "diff");
      inHunk = false;
      continue;
    }

    if (line.startsWith("+++ ")) {
      const nextNew = stripDiffPrefix(line.slice(4));
      const resolved = nextNew === "/dev/null" ? (oldPath ?? filename ?? "diff") : nextNew;
      if (!current) current = ensureFile(resolved);
      else current.path = resolved;
      inHunk = false;
      continue;
    }

    if (HUNK_HEADER_RE.test(line)) {
      if (!current) current = ensureFile(filename ?? "diff");
      inHunk = true;
      current.lines.push({ kind: "hunk", text: line });
      continue;
    }

    if (!current || !inHunk) continue;

    if (line.startsWith("+")) {
      current.additions += 1;
      current.lines.push({ kind: "added", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      current.deletions += 1;
      current.lines.push({ kind: "removed", text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      current.lines.push({ kind: "context", text: line.slice(1) });
    } else if (line.startsWith("\\ No newline")) {
      current.lines.push({ kind: "hunk", text: line });
    }
  }

  const nonEmpty = files.filter((file) => file.lines.length > 0);
  return nonEmpty.length > 0 ? nonEmpty : null;
}
