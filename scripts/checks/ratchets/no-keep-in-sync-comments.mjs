export const message =
  "A comment cannot keep two copies in sync (`keep in sync`, `same order as`, `must match`, `kept in step`). Share one primitive or constant, or assert the pair in scripts/checks/kept-in-step.test.mjs.";

export const include = [
  "{apps,packages,infra,scripts}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,astro,css,sql,swift,kt,gradle}",
  "{apps,packages,infra,scripts}/**/*.{sh,py,yaml,yml,toml}",
  "{apps,packages,infra,scripts}/**/Dockerfile*",
];

export const exclude = [
  "**/*.{test,spec,test-support}.*",
  "**/__tests__/**",
  "**/e2e/**",
  "**/test_*.py",
  "apps/www/src/i18n/**",
  "scripts/checks/ratchets/**",
  "scripts/checks/kept-in-step.test.mjs",
];

const SYNC_PHRASE = /\b(?:keep in sync|same order as|must match|kept in step)\b/i;
const HASH_COMMENT_FILES = /\.(?:sh|py|ya?ml|toml)$|\/Dockerfile[^/]*$/;

const REGEX_LITERAL = String.raw`(?<=(?:[(,=:\[!&|?{;>]|return)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/`;
const SLASH_TOKEN = new RegExp(
  [
    String.raw`(\/\/[^\n]*)`,
    String.raw`(\/\*[\s\S]*?\*\/)`,
    String.raw`(<!--[\s\S]*?-->)`,
    String.raw`(^\s*--[^\n]*)`,
    REGEX_LITERAL,
    String.raw`"(?:\\.|[^"\\\n])*"`,
    String.raw`'(?:\\.|[^'\\\n])*'`,
    String.raw`\x60(?:\\[\s\S]|[^\\\x60])*\x60`,
  ].join("|"),
  "gm",
);
const HASH_TOKEN =
  /(#[^\n]*)|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;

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

export function count(text, file = "") {
  if (!SYNC_PHRASE.test(text)) return [];
  const token = HASH_COMMENT_FILES.test(file) ? HASH_TOKEN : SLASH_TOKEN;
  const globalPhrase = new RegExp(SYNC_PHRASE.source, "gi");
  const hits = [];
  for (const match of text.matchAll(token)) {
    const comment = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!comment) continue;
    for (const phrase of comment.matchAll(globalPhrase)) {
      const offset = match.index + phrase.index;
      hits.push({ line: lineNumberAt(text, offset), text: lineTextAt(text, offset) });
    }
  }
  return hits;
}
