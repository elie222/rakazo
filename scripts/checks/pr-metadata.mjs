// Checks a pull request's title, description and file scope against the conventions in AGENTS.md.
// Bot PRs skip editorial checks but still enforce the file size baseline.
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { isSizeExempt } from "./file-kinds.mjs";
import { loadRules, ruleBaselinePath, rulesPath } from "./ratchets.mjs";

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

/** `files` is a list of `{ status, path }` from `git diff --raw`, status A, M, D or R. */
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
  const movedSources = new Set(moves.values());
  return Object.entries(after)
    .filter(([path, excess]) => {
      if (movedSources.has(path)) return true;
      const source = moves.get(path) ?? path;
      return !Object.hasOwn(before, source) || excess > before[source];
    })
    .map(([path]) => `Split ${JSON.stringify(path)} instead of raising its 1,000-line exception.`);
}

// The ratchet loader names a rule after its module and reads the baseline beside it.
// Keep that name stable even when the files move to a different topic folder.
export function fileSizeBaselinePath(entries) {
  const regularPath = (name) => {
    const matches = entries.filter((entry) => entry.endsWith(`/${name}`));
    if (!matches.length) return;
    if (matches.length !== 1 || !/^100(?:644|755) /.test(matches[0])) {
      throw new Error(`Keep a single regular ${name} file.`);
    }
    return matches[0].slice(matches[0].indexOf(" ") + 1);
  };
  const rule = regularPath("max-file-lines.mjs");
  const root = `${rulesPath}/`;
  const expected = rule?.startsWith(root) && ruleBaselinePath(rule.slice(root.length));
  if (!expected) throw new Error("Keep max-file-lines.mjs in a ratchet rule folder.");
  const baseline = regularPath(expected.split("/").at(-1));
  if (baseline && baseline !== root + expected) {
    throw new Error("Keep the max-file-lines baseline beside the rule.");
  }
  return baseline;
}

function baselineAt(ref) {
  const entries = execFileSync(
    "git",
    ["ls-tree", "-rz", "--format=%(objectmode) %(path)", ref, "--", rulesPath],
    { encoding: "utf8" },
  ).split("\0");
  const path = fileSizeBaselinePath(entries);
  return path
    ? JSON.parse(execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8" }))
    : {};
}

// Read the proposed blobs by object id. A non-UTF-8 path still needs a size check,
// but cannot name a JSON allowance or transfer one from another file.
export function parseChanges(raw) {
  const fields = raw.toString("latin1").split("\0");
  const files = [];
  for (let i = 0; fields[i]; ) {
    const [, mode, , blob, change] = fields[i++].split(" ");
    const status = change[0];
    const previous = status === "R" ? Buffer.from(fields[i++], "latin1") : undefined;
    const name = Buffer.from(fields[i++], "latin1");
    const path = name.toString();
    if (previous)
      files.push({ status: "D", path: previous.toString(), validPath: isUtf8(previous) });
    files.push({
      status: previous ? "A" : status,
      path,
      blob,
      mode,
      validPath: isUtf8(name),
      previousPath: previous && isUtf8(previous) && isUtf8(name) ? previous.toString() : undefined,
    });
  }
  return files;
}

export function sourceSizeProblems(rule, baseline, files, readBlob) {
  const problems = [];
  for (const { status, path, validPath, blob, mode } of files) {
    const allowed = validPath && Object.hasOwn(baseline, path) ? baseline[path] : 0;
    const skipped =
      status === "D" || mode === "160000" || !rule.matches(path) || isSizeExempt(path);
    if (!skipped && mode === "120000") {
      problems.push(
        `Use a regular source file instead of a symbolic link at ${JSON.stringify(path)}.`,
      );
      continue;
    }
    const hits = skipped ? [] : rule.hits(readBlob(blob), path);
    if (hits.length < allowed)
      problems.push(
        `${JSON.stringify(path)}: run node scripts/checks/ratchets.mjs --tighten max-file-lines.`,
      );
    if (hits.length > allowed)
      problems.push(`${JSON.stringify(path)}: ${hits[0].text}. Split the file.`);
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PR_AUTHOR_TYPE, PR_TITLE = "", PR_BODY = "", BASE_SHA } = process.env;
  if (!BASE_SHA) throw new Error("Set BASE_SHA to the pull request's base commit.");
  const sizeOnly = process.argv[2] === "--size-only";
  const head = sizeOnly ? "HEAD" : (process.argv[2] ?? "HEAD");
  const files = parseChanges(
    execFileSync("git", ["diff", "--raw", "--no-abbrev", "-z", "--find-renames", BASE_SHA, head], {
      maxBuffer: 1 << 26,
    }),
  );
  const problems =
    sizeOnly || PR_AUTHOR_TYPE === "Bot"
      ? []
      : pullRequestProblems({
          title: PR_TITLE,
          body: PR_BODY,
          files,
        });
  const after = baselineAt(head);
  const before = baselineAt(BASE_SHA);
  const allowances = fileSizeProblems(before, after, files);
  problems.push(...allowances);
  if (!allowances.length) {
    // The separate pull_request_target run loads the rule from its trusted checkout.
    const [rule] = await loadRules(undefined, "max-file-lines");
    if (!rule) throw new Error("Missing trusted max-file-lines rule.");
    // Tightening an allowance alone must also check the unchanged source.
    const changed = new Set(files.filter((file) => file.validPath).map((file) => file.path));
    const tightened = Object.keys(before)
      .filter((path) => before[path] !== after[path] && !changed.has(path))
      .map((path) => ({ path, validPath: true, blob: `${head}:${path}` }));
    problems.push(
      ...sourceSizeProblems(rule, after, [...files, ...tightened], (blob) =>
        execFileSync("git", ["cat-file", "blob", blob], { encoding: "utf8", maxBuffer: 1 << 27 }),
      ),
    );
  }
  for (const problem of problems) console.error(`::error::${problem}`);
  process.exitCode = problems.length > 0 ? 1 : 0;
}
