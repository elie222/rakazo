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

const MAX_DIFF_LINES = 5_000;
const MAX_DIFF_CHARS = 512_000;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const METADATA_LINE_RE =
  /^(?:rename from |rename to |copy from |copy to |new file mode |deleted file mode |old mode |new mode |Binary files |GIT binary patch)/;

function decodeGitPath(path: string): string {
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    const inner = path.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "\\" && i + 1 < inner.length) {
        const oct = /^[0-7]{3}/.exec(inner.slice(i + 1));
        if (oct) {
          bytes.push(Number.parseInt(oct[0], 8));
          i += 3;
          continue;
        }
        const esc = inner[i + 1];
        i += 1;
        if (esc === "t") bytes.push(0x09);
        else if (esc === "n") bytes.push(0x0a);
        else if (esc === "r") bytes.push(0x0d);
        else bytes.push(...new TextEncoder().encode(esc ?? ""));
        continue;
      }
      const cp = inner.codePointAt(i)!;
      bytes.push(...new TextEncoder().encode(String.fromCodePoint(cp)));
      if (cp > 0xffff) i += 1;
    }
    return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
  }
  return path;
}

function decodeDiffPath(raw: string): string {
  const path = decodeGitPath(raw.trim().replace(/\t.*$/, ""));
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

/** Linear-time parser for `diff --git <old> <new>` supporting quoted, unquoted, or mixed paths. */
function parseGitDiffPath(line: string): { oldPath: string | null; newPath: string } {
  const rest = line.slice("diff --git ".length).trim();
  if (rest.startsWith('"')) {
    let end = 1;
    while (end < rest.length) {
      if (rest[end] === "\\") {
        end += 2;
        continue;
      }
      if (rest[end] === '"') {
        end += 1;
        break;
      }
      end += 1;
    }
    const oldRaw = rest.slice(0, end);
    const newRaw = rest.slice(end).trimStart();
    if (newRaw.length > 0) {
      return { oldPath: decodeDiffPath(oldRaw), newPath: decodeDiffPath(newRaw) };
    }
  }
  // Git leaves spaces unquoted. A path like "project b/notes" contains its own delimiter.
  const middle = Math.floor(rest.length / 2);
  const repeated =
    rest.startsWith("a/") &&
    rest.startsWith(" b/", middle) &&
    rest.slice(2, middle) === rest.slice(middle + 3);
  const splitIdx = repeated ? middle : rest.lastIndexOf(" b/");
  if (splitIdx !== -1) {
    return {
      oldPath: decodeDiffPath(rest.slice(0, splitIdx)),
      newPath: decodeDiffPath(rest.slice(splitIdx + 1)),
    };
  }
  const quotedNewIdx = rest.indexOf(' "');
  if (quotedNewIdx !== -1) {
    return {
      oldPath: decodeDiffPath(rest.slice(0, quotedNewIdx)),
      newPath: decodeDiffPath(rest.slice(quotedNewIdx + 1)),
    };
  }
  const spaceIdx = rest.indexOf(" ");
  if (spaceIdx !== -1) {
    return {
      oldPath: decodeDiffPath(rest.slice(0, spaceIdx)),
      newPath: decodeDiffPath(rest.slice(spaceIdx + 1)),
    };
  }
  return { oldPath: null, newPath: decodeDiffPath(rest) };
}

/**
 * Parses a unified or `git diff` patch into per-file sections. Returns null when the text
 * is not a recognizable diff or exceeds the line/size budget, so plain text and huge patches
 * fall back to normal `<pre>` rendering.
 */
export function parseUnifiedDiff(text: string, filename?: string): DiffFile[] | null {
  if (text.length > MAX_DIFF_CHARS) return null;
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > MAX_DIFF_LINES) return null;

  const hasGitHeader = lines.some((line) => line.startsWith("diff --git "));
  const hasFileHeaderPair = lines.some(
    (line, idx) => line.startsWith("--- ") && Boolean(lines[idx + 1]?.startsWith("+++ ")),
  );
  if (!hasGitHeader && !hasFileHeaderPair) return null;

  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let currentHasHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;
  let oldPath: string | null = null;

  const startFile = (path: string): DiffFile => {
    const file: DiffFile = { path, additions: 0, deletions: 0, lines: [] };
    files.push(file);
    currentHasHunk = false;
    oldRemaining = 0;
    newRemaining = 0;
    return file;
  };

  for (const line of lines) {
    const inHunk = oldRemaining > 0 || newRemaining > 0;

    if (inHunk) {
      if (line.startsWith("+") && newRemaining > 0) {
        current!.additions += 1;
        newRemaining -= 1;
        current!.lines.push({ kind: "added", text: line.slice(1) });
        continue;
      }
      if (line.startsWith("-") && oldRemaining > 0) {
        current!.deletions += 1;
        oldRemaining -= 1;
        current!.lines.push({ kind: "removed", text: line.slice(1) });
        continue;
      }
      if (line.startsWith(" ") && oldRemaining > 0 && newRemaining > 0) {
        oldRemaining -= 1;
        newRemaining -= 1;
        current!.lines.push({ kind: "context", text: line.slice(1) });
        continue;
      }
      if (line === "" && oldRemaining > 0 && newRemaining > 0) {
        oldRemaining -= 1;
        newRemaining -= 1;
        current!.lines.push({ kind: "context", text: "" });
        continue;
      }
      if (line.startsWith("\\ No newline")) {
        current!.lines.push({ kind: "hunk", text: line });
        continue;
      }
      oldRemaining = 0;
      newRemaining = 0;
    }

    if (current && currentHasHunk && line.startsWith("\\ No newline")) {
      current.lines.push({ kind: "hunk", text: line });
      continue;
    }

    if (line.startsWith("diff --git ")) {
      const parsed = parseGitDiffPath(line);
      oldPath = parsed.oldPath;
      current = startFile(parsed.newPath);
      continue;
    }

    if (line.startsWith("--- ")) {
      const nextOld = decodeDiffPath(line.slice(4));
      oldPath = nextOld === "/dev/null" ? null : nextOld;
      // Start a new file for non-git multi-file unified diffs only after the previous file had hunks.
      if (!current || currentHasHunk) {
        current = startFile(oldPath ?? filename ?? "diff");
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      const nextNew = decodeDiffPath(line.slice(4));
      const resolved = nextNew === "/dev/null" ? (oldPath ?? filename ?? "diff") : nextNew;
      if (!current) current = startFile(resolved);
      else current.path = resolved;
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      if (!current) current = startFile(filename ?? "diff");
      currentHasHunk = true;
      oldRemaining = hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10);
      newRemaining = hunkMatch[4] === undefined ? 1 : Number.parseInt(hunkMatch[4], 10);
      current.lines.push({ kind: "hunk", text: line });
      continue;
    }

    if (current && METADATA_LINE_RE.test(line)) {
      // Rename and copy destinations have no synthetic b/ prefix.
      const destination = /^(?:rename|copy) to (.+)$/.exec(line)?.[1];
      if (destination) current.path = decodeGitPath(destination);
      current.lines.push({ kind: "hunk", text: line });
    }
  }

  const nonEmpty = files.filter((file) => file.lines.length > 0);
  return nonEmpty.length > 0 ? nonEmpty : null;
}
