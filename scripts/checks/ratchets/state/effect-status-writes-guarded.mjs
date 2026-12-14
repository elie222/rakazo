export const message =
  'A write that sets an external effect\'s status must say which statuses it moves from, or an effect that changed after your read is overwritten. Put the expected status in the `where`, or `status: approvalEffectStatusSources("<to>")` / `mediaJobStatusSources("<to>")` from @autobots/core when every legal source applies.';

export const include = ["{apps,packages}/**/*.{ts,tsx,mts}"];

// Test fixtures and eval harnesses seed an effect's status on purpose.
export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "packages/testkit/**",
];

const EFFECT_WRITE = /\bexternalEffect\.(?:update|updateMany|updateManyAndReturn)\(/g;

export function count(text) {
  const hits = [];
  for (const match of text.matchAll(EFFECT_WRITE)) {
    const args = balanced(text, match.index + match[0].length - 1, "(", ")");
    if (args === undefined) continue;
    const data = objectAfter(args, "data");
    if (!data || !/(?:^|[{,\s])status\s*[:,}]/.test(data)) continue;
    const where = objectAfter(args, "where");
    // A `where` built elsewhere is not read here.
    if (where === undefined || /(?:^|[{,\s])status\b/.test(where)) continue;
    hits.push(hitAt(text, match.index));
  }
  return hits;
}

// The `{ ... }` given to the top-level `key:` of an argument list.
function objectAfter(args, key) {
  const found = new RegExp(`(?:^|[{,\\s])${key}\\s*:\\s*\\{`).exec(args);
  if (!found) return undefined;
  return balanced(args, found.index + found[0].length - 1, "{", "}");
}

function balanced(text, open, opening, closing) {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === opening) depth++;
    else if (text[index] === closing && --depth === 0) return text.slice(open + 1, index);
  }
  return undefined;
}

function hitAt(text, start) {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", start);
  return {
    line: text.slice(0, start).split("\n").length,
    text: text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim(),
  };
}
