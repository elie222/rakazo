// Checks a pull request's title, description and file scope against the conventions in AGENTS.md.
// Bot PRs skip editorial checks but still enforce the file size baseline.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REQUIRED_SECTIONS = ["What", "Why", "Changes", "Tested"];
const TYPE_PREFIX =
  /^\s*(?:\[[^\]]*\]|(?:feat|fix|chore|docs|refactor|test|tests|perf|build|ci|style|revert)(?:\([^)]*\))?!?:)/i;
// /home/ is left out: computers and containers have real /home paths worth naming.
const LOCAL_PATH = /(?:^|[\s`'"(=:])(?:\/Users\/|[A-Z]:\\Users\\)(?!<|\{|\$|\.\.\.)[\w.-]+/;
const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi;
const ALLOWED_EMAIL =
  /(?:@users\.noreply\.github\.com|^noreply@anthropic\.com|@example\.(?:com|org|net)|@rakazo\.example)$/i;
const RELEASE_TITLE = /^Release v\d+\.\d+\.\d+$/;
const CATALOG = /(?:^|\/)locales\/[^/]+\/messages\.po$/;

function sections(body) {
  return [...body.matchAll(/^## +(.+?)\s*$/gm)].map((match) => ({
    name: match[1],
    start: match.index + match[0].length,
    headingStart: match.index,
  }));
}

export function titleProblems(title) {
  return TYPE_PREFIX.test(title)
    ? ["Title: write one plain sentence and put the type in a label, not a [Bug] or feat: prefix."]
    : [];
}

export function bodyProblems(body) {
  const text = body.replace(/<!--[\s\S]*?-->/g, "").replace(/```[\s\S]*?```/g, "");
  const found = sections(text);
  const names = found.map((section) => section.name);
  const missing = REQUIRED_SECTIONS.filter((name) => !names.includes(name));
  if (missing.length > 0) {
    return [`Description: add the ${missing.map((name) => `## ${name}`).join(", ")} section(s).`];
  }
  const problems = [];
  if (!text.trimStart().startsWith("## What")) {
    problems.push("Description: start with the ## What section.");
  }
  const order = names.filter((name) => REQUIRED_SECTIONS.includes(name));
  if (order.join() !== REQUIRED_SECTIONS.join()) {
    problems.push(
      "Description: order the sections What, Why, Changes, Tested (Risk may go anywhere after What).",
    );
  }
  for (const [i, section] of found.entries()) {
    const end = found[i + 1]?.headingStart ?? text.length;
    if (REQUIRED_SECTIONS.includes(section.name) && text.slice(section.start, end).trim() === "") {
      problems.push(`Description: fill in the ## ${section.name} section.`);
    }
  }
  return problems;
}

export function privacyProblems(text) {
  const problems = [];
  if (LOCAL_PATH.test(text)) {
    problems.push("Public text: replace local paths (/Users/…) with repo-relative paths.");
  }
  const emails = [...text.matchAll(EMAIL)]
    .map((match) => match[0])
    .filter((email) => !ALLOWED_EMAIL.test(email));
  if (emails.length > 0) {
    problems.push(
      "Public text: remove email addresses; use a placeholder such as user@example.com.",
    );
  }
  return problems;
}

/** `files` is a list of `{ status, path }` from `git diff --name-status`, status A, M, D or R. */
export function scopeProblems(title, files) {
  const problems = [];
  if (files.some((file) => file.path === "CHANGELOG.md") && !RELEASE_TITLE.test(title)) {
    problems.push(
      "Scope: only the release pull request edits CHANGELOG.md; describe the change in ## What and ## Risk instead.",
    );
  }
  const catalogs = files.filter((file) => CATALOG.test(file.path));
  const addsLanguage = catalogs.some((file) => file.status === "A");
  const translationOnly = files.every((file) => CATALOG.test(file.path));
  if (catalogs.length > 0 && !addsLanguage && !translationOnly) {
    problems.push(
      "Scope: feature pull requests change UI strings in code only. Revert the messages.po edits (no intl:extract); the catalog sync picks them up.",
    );
  }
  return problems;
}

export function pullRequestProblems({ title, body, files }) {
  // The catalog sync writes its own description.
  const translationOnly = files.length > 0 && files.every((file) => CATALOG.test(file.path));
  return [
    ...titleProblems(title),
    ...(translationOnly ? [] : bodyProblems(body)),
    ...privacyProblems(`${title}\n${body}`),
    ...scopeProblems(title, files),
  ];
}

const sizeBaseline = /^scripts\/checks\/ratchets\/(?:[^/]+\/)*max-file-lines\.baseline\.json$/;

export function fileSizeProblems(before, after, files = []) {
  for (const baseline of [before, after]) {
    if (
      !baseline ||
      typeof baseline !== "object" ||
      Array.isArray(baseline) ||
      Object.values(baseline).some((value) => !Number.isSafeInteger(value) || value <= 0)
    ) {
      return ["File size exceptions must map paths to positive integer line counts."];
    }
  }
  const moves = new Map(
    files.filter((file) => file.previousPath).map((file) => [file.path, file.previousPath]),
  );
  return Object.entries(after)
    .filter(([path, excess]) => {
      const source = moves.get(path) ?? path;
      return !Object.hasOwn(before, source) || excess > before[source];
    })
    .map(([path]) => `Split ${JSON.stringify(path)} instead of raising its 1,000-line exception.`);
}

function baselineAt(ref, paths) {
  if (paths.length > 1) throw new Error("Keep a single max-file-lines baseline.");
  if (!paths.length) return {};
  const { path } = paths[0];
  const entry = execFileSync("git", ["--literal-pathspecs", "ls-tree", ref, "--", path], {
    encoding: "utf8",
  });
  if (!entry.startsWith("100644 blob ") && !entry.startsWith("100755 blob ")) {
    throw new Error("The max-file-lines baseline must be a regular file.");
  }
  return JSON.parse(execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8" }));
}

function changedFiles(base, head) {
  const fields = execFileSync(
    "git",
    ["diff", "--name-status", "-z", "--find-renames", base, head],
    {
      encoding: "utf8",
    },
  ).split("\0");
  const files = [];
  for (let i = 0; fields[i]; ) {
    const status = fields[i++][0];
    const path = fields[i++];
    // Keep the old delete/add semantics for scope checks, but carry the allowance with the source.
    if (status === "R") {
      files.push({ status: "D", path }, { status: "A", path: fields[i++], previousPath: path });
    } else {
      files.push({ status, path });
    }
  }
  return files;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PR_AUTHOR_TYPE, PR_TITLE = "", PR_BODY = "", BASE_SHA } = process.env;
  if (!BASE_SHA) throw new Error("Set BASE_SHA to the pull request's base commit.");
  const head = process.argv[2] ?? "HEAD";
  const files = changedFiles(BASE_SHA, head);
  const problems =
    PR_AUTHOR_TYPE === "Bot"
      ? []
      : pullRequestProblems({
          title: PR_TITLE,
          body: PR_BODY,
          files,
        });
  const changed = files.filter((file) => sizeBaseline.test(file.path));
  if (changed.length) {
    const before = baselineAt(
      BASE_SHA,
      changed.filter((file) => file.status !== "A"),
    );
    const after = baselineAt(
      head,
      changed.filter((file) => file.status !== "D"),
    );
    problems.push(...fileSizeProblems(before, after, files));
  }
  for (const problem of problems) console.error(`::error::${problem}`);
  process.exitCode = problems.length > 0 ? 1 : 0;
}
