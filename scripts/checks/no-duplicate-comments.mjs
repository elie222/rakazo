// Flags normalized comment sentences of 5+ words repeated across 3+ production files.
// Copy-pasted comment conventions usually mean duplicated logic or a rule that belongs in one
// shared primitive or check. Run with --tighten after cleaning up copies to lower the baseline.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isTestFile } from "./file-kinds.mjs";
import { formatBaseline, repoFiles } from "./ratchets.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
export const baselinePath = path.join(here, "no-duplicate-comments.baseline.json");
export const MIN_WORDS = 5;
export const MIN_FILES = 3;

const SOURCE = /^(?:apps|packages|infra)\/.+\.(?:ts|tsx|js|mjs)$/;
// Generated files, type declarations, locale bundles, tests and optional private checkout mounts.
const SKIP =
  /\.test-support\.|\/__tests__\/|\/e2e\/|\.d\.ts$|\/generated\/|\/locales\/|^apps\/exact\//;
const SKIP_COMMENT =
  /(?:biome-ignore|@ts-(?:expect-error|ignore|nocheck)|(?:istanbul|v8|c8)\s+ignore|spdx-license-identifier|apache license|mit license|licensed under|\bcopyright\b)/i;

const REGEX_LITERAL = String.raw`(?<=(?:[(,=:\[!&|?{;>]|return)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/`;
const TOKEN = new RegExp(
  [
    String.raw`(\/\/[^\n]*)`,
    String.raw`(\/\*[\s\S]*?\*\/)`,
    REGEX_LITERAL,
    String.raw`"(?:\\.|[^"\\\n])*"`,
    String.raw`'(?:\\.|[^'\\\n])*'`,
    String.raw`\x60(?:\\[\s\S]|[^\\\x60])*\x60`,
  ].join("|"),
  "g",
);

function lineNumberAt(text, index) {
  let line = 1;
  for (let pos = text.indexOf("\n"); pos !== -1 && pos < index; pos = text.indexOf("\n", pos + 1)) {
    line += 1;
  }
  return line;
}

/** Extracts normalized 5+-word sentences from comments in one source file, mapped to first line. */
export function extractCommentSentences(text) {
  const blocks = [];
  let run = null;
  let runEnd = -1;
  let runLine = -1;

  for (const match of text.matchAll(TOKEN)) {
    const lineComment = match[1];
    const blockComment = match[2];
    if (!lineComment && !blockComment) continue;

    if (blockComment) {
      if (run) {
        blocks.push(run);
        run = null;
      }
      if (!SKIP_COMMENT.test(blockComment)) blocks.push({ start: match.index, raw: blockComment });
      continue;
    }

    if (SKIP_COMMENT.test(lineComment)) {
      if (run) {
        blocks.push(run);
        run = null;
      }
      continue;
    }

    const line = lineNumberAt(text, match.index);
    const between = run ? text.slice(runEnd, match.index) : "";
    if (run && line === runLine + 1 && /^[ \t]*\r?\n[ \t]*$/.test(between)) {
      run.raw += `\n${lineComment}`;
      runEnd = match.index + lineComment.length;
      runLine = line;
    } else {
      if (run) blocks.push(run);
      run = { start: match.index, raw: lineComment };
      runEnd = match.index + lineComment.length;
      runLine = line;
    }
  }
  if (run) blocks.push(run);

  const sentences = new Map();
  for (const block of blocks) {
    const cleaned = block.raw
      .replace(/^\/\*\*?|\*\/$/g, "")
      .replace(/^\s*(?:\/\/|\*)\s?/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    for (const part of cleaned.split(/(?<=[.;:])\s+/)) {
      const normalized = part
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
      if (!normalized || normalized.split(" ").length < MIN_WORDS) continue;
      if (!sentences.has(normalized)) sentences.set(normalized, lineNumberAt(text, block.start));
    }
  }
  return sentences;
}

export function isScannedFile(file) {
  return SOURCE.test(file) && !isTestFile(file) && !SKIP.test(file);
}

/**
 * Returns Map<normalizedSentence, Array<{ file, line }>> for every sentence present in at least
 * `MIN_FILES` distinct production files.
 */
export function findDuplicateComments(root = repoRoot, files = repoFiles(root)) {
  const bySentence = new Map();
  for (const file of files) {
    if (!isScannedFile(file)) continue;
    let text;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "EISDIR") continue;
      throw error;
    }
    for (const [sentence, line] of extractCommentSentences(text)) {
      let sites = bySentence.get(sentence);
      if (!sites) {
        sites = [];
        bySentence.set(sentence, sites);
      }
      sites.push({ file, line });
    }
  }

  const duplicates = new Map();
  for (const [sentence, sites] of bySentence) {
    if (sites.length >= MIN_FILES) {
      duplicates.set(
        sentence,
        sites.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)),
      );
    }
  }
  return duplicates;
}

export function readBaseline(file = baselinePath) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

export function duplicateViolations(baseline, found) {
  const offenders = [];
  for (const [sentence, sites] of found) {
    const allowed = Object.hasOwn(baseline, sentence) ? baseline[sentence] : 0;
    if (sites.length > allowed) offenders.push({ sentence, sites, allowed });
  }
  return offenders.sort(
    (a, b) => b.sites.length - a.sites.length || (a.sentence < b.sentence ? -1 : 1),
  );
}

export function duplicateSlack(baseline, found) {
  return Object.entries(baseline)
    .map(([sentence, allowed]) => ({
      sentence,
      allowed,
      current: found.get(sentence)?.length ?? 0,
    }))
    .filter(({ allowed, current }) => allowed > current);
}

/** Lowers counts to current and drops entries below MIN_FILES. Never raises or adds entries. */
export function tightenBaseline(baseline, found) {
  const next = {};
  for (const [sentence, allowed] of Object.entries(baseline)) {
    const current = found.get(sentence)?.length ?? 0;
    if (current >= MIN_FILES) next[sentence] = Math.min(allowed, current);
  }
  return next;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2];
  const found = findDuplicateComments();
  if (arg === "--tighten") {
    writeFileSync(baselinePath, formatBaseline(tightenBaseline(readBaseline(), found)));
  } else if (arg === "--freeze") {
    if (existsSync(baselinePath)) {
      throw new Error(
        "no-duplicate-comments already has a baseline; --freeze only writes the first one",
      );
    }
    const counts = Object.fromEntries(
      [...found].map(([sentence, sites]) => [sentence, sites.length]),
    );
    writeFileSync(baselinePath, formatBaseline(counts));
  } else {
    throw new Error("Usage: node scripts/checks/no-duplicate-comments.mjs --tighten | --freeze");
  }
}
