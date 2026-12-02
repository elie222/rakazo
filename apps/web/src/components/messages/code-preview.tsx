import type { ReactNode } from "react";

type CodeLanguage = "diff" | "shell";

const DIFF_MIME_TYPES = new Set(["text/x-diff", "text/x-patch"]);
const SHELL_MIME_TYPES = new Set(["application/x-sh", "text/x-shellscript", "text/x-sh"]);

/** Which colored view a text file gets, by its type, its name or its first line. */
export function codeLanguage(name: string, mimeType: string, text: string): CodeLanguage | null {
  const type = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (DIFF_MIME_TYPES.has(type) || /\.(diff|patch)$/i.test(name) || text.startsWith("diff --git "))
    return "diff";
  if (
    SHELL_MIME_TYPES.has(type) ||
    /\.(sh|bash|zsh)$/i.test(name) ||
    /^#![^\n]*\b(?:ba|z|da|k)?sh\b/.test(text)
  )
    return "shell";
  return null;
}

type DiffLine = "added" | "removed" | "hunk" | "header" | "context";

export function diffLineKind(line: string): DiffLine {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) return "header";
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "removed";
  if (line.startsWith("@@")) return "hunk";
  if (/^(diff --git |index |new file mode |deleted file mode |similarity |rename )/.test(line))
    return "header";
  return "context";
}

const DIFF_CLASS: Record<DiffLine, string> = {
  added: "bg-success/10 text-success",
  removed: "bg-destructive/10 text-destructive",
  hunk: "text-muted-foreground",
  header: "font-medium text-muted-foreground",
  context: "",
};

type ShellToken = "comment" | "string" | "variable" | "keyword" | "plain";

const SHELL_KEYWORDS =
  "if|then|else|elif|fi|for|in|do|done|while|until|case|esac|function|return|exit|export|local|readonly|set|unset|source|trap|shift|break|continue";
const SHELL_PATTERN = new RegExp(
  [
    String.raw`(?<comment>(?<=^|\s)#.*)`,
    String.raw`(?<string>'[^']*'?|"(?:[^"\\]|\\.)*"?)`,
    String.raw`(?<variable>\$\{[^}]*\}?|\$[A-Za-z_]\w*|\$[0-9@#?*$!-])`,
    String.raw`(?<keyword>\b(?:${SHELL_KEYWORDS})\b)`,
  ].join("|"),
  "g",
);

/** A shell line split into tokens; the plain parts keep the text between matches. */
export function shellTokens(line: string): { kind: ShellToken; text: string }[] {
  const tokens: { kind: ShellToken; text: string }[] = [];
  let at = 0;
  for (const match of line.matchAll(SHELL_PATTERN)) {
    if (match.index > at) tokens.push({ kind: "plain", text: line.slice(at, match.index) });
    const groups = match.groups ?? {};
    const kind = (["comment", "string", "variable", "keyword"] as const).find(
      (name) => groups[name] !== undefined,
    );
    tokens.push({ kind: kind ?? "plain", text: match[0] });
    at = match.index + match[0].length;
  }
  if (at < line.length) tokens.push({ kind: "plain", text: line.slice(at) });
  return tokens;
}

const SHELL_CLASS: Record<ShellToken, string> = {
  comment: "text-muted-foreground italic",
  string: "text-success",
  variable: "text-warning",
  keyword: "font-semibold",
  plain: "",
};

/** A text file's preview: colored when it is a patch or a shell script, as written otherwise. */
export function PlainText({
  name,
  mimeType,
  text,
}: {
  name: string;
  mimeType: string;
  text: string;
}) {
  const language = codeLanguage(name, mimeType, text);
  return language ? <CodePreview text={text} language={language} /> : text;
}

/**
 * A patch with added lines tinted green and removed lines red, or a shell script with its
 * comments, strings, variables and keywords set apart, line by line so copying keeps the text.
 */
function CodePreview({ text, language }: { text: string; language: CodeLanguage }) {
  return text.split("\n").map((line, index) => {
    let content: ReactNode = line;
    let className = "";
    if (language === "diff") className = DIFF_CLASS[diffLineKind(line)];
    else
      content = shellTokens(line).map((token, position) => (
        <span key={position} className={SHELL_CLASS[token.kind]}>
          {token.text}
        </span>
      ));
    return (
      <span key={index} className={`block min-h-6 ${className}`}>
        {content}
      </span>
    );
  });
}
