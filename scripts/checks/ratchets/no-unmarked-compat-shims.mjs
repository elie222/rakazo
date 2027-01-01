export const message =
  "Mark server-side compatibility code for older releases or rolling deploys with `compat-shim(after vX.Y.Z)` (naming the latest release in CHANGELOG.md) so `compat-shims.test.mjs` removes it once nothing running needs it.";

export const include = [
  "{apps/api,apps/worker,packages,infra}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py}",
];

export const exclude = [
  "**/*.{test,spec,test-support}.*",
  "**/__tests__/**",
  "**/e2e/**",
  "**/test_*.py",
  "packages/db/prisma/**",
  // Wire contracts and client-shared UI/i18n packages support older servers permanently.
  "packages/{chat-ui,contracts,i18n,page-kit,testkit,ui-tokens,ui-web}/**",
];

const COMPAT_PHRASE =
  /\b(?:(?:previous|prior|older|old)[- ]releases?|old(?:er)?[- ]workers?|pre[- ]v\d+|during[- ](?:a[- ])?(?:rolling[- ])?deploys?|rolling[- ](?:deploys?|upgrades?))\b/i;
const MARKER = /compat-shim\(after v\d+\.\d+\.\d+\)/;

const REGEX_LITERAL = String.raw`(?<=(?:[(,=:\[!&|?{;>]|return)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/`;
const JS_TOKEN = new RegExp(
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
const PY_TOKEN = /(#[^\n]*)|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;

function lineNumberAt(text, index) {
  let line = 1;
  for (let pos = text.indexOf("\n"); pos !== -1 && pos < index; pos = text.indexOf("\n", pos + 1)) {
    line += 1;
  }
  return line;
}

function lineTextAt(text, index) {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  const trimmed = text.slice(start, end === -1 ? undefined : end).trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
}

/**
 * Extracts comment blocks so a single `compat-shim(after vX.Y.Z)` marker anywhere in a multi-line
 * block or consecutive line-comment run covers the whole block.
 */
function commentBlocks(text, isPython) {
  const token = isPython ? PY_TOKEN : JS_TOKEN;
  const blocks = [];
  let run = null;
  let runEnd = -1;
  let runLine = -1;

  for (const match of text.matchAll(token)) {
    const lineComment = match[1];
    const blockComment = isPython ? undefined : match[2];
    if (!lineComment && !blockComment) continue;

    if (blockComment) {
      if (run) {
        blocks.push(run);
        run = null;
      }
      blocks.push({ start: match.index, raw: blockComment });
      continue;
    }

    const line = lineNumberAt(text, match.index);
    const between = run ? text.slice(runEnd, match.index) : "";
    // Merge consecutive line comments separated only by a single newline and indentation.
    if (run && line === runLine + 1 && /^[ \t]*\r?\n[ \t]*$/.test(between)) {
      run.raw += `${between}${lineComment}`;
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
  return blocks;
}

export function count(text, file = "") {
  if (!COMPAT_PHRASE.test(text)) return [];
  const hits = [];
  for (const block of commentBlocks(text, file.endsWith(".py"))) {
    if (MARKER.test(block.raw)) continue;
    const match = COMPAT_PHRASE.exec(block.raw);
    if (!match) continue;
    const offset = block.start + match.index;
    hits.push({ line: lineNumberAt(text, offset), text: lineTextAt(text, offset) });
  }
  return hits;
}
