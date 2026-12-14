export const message =
  'A write that sets a run\'s status must say which statuses it moves from, or a run that changed after your read is overwritten. Put the statuses this write may change in its `where` (e.g. `status: "queued"`). When every legal predecessor is fine, use `status: runStatusSources("<to>")` from @autobots/core or cancel through cancelRunsInTransaction.';

export const include = ["{apps,packages}/**/*.{ts,tsx,mts}"];

// Test fixtures and eval harnesses seed a run's status on purpose.
export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "packages/testkit/**",
];

const RUN_WRITE = /\brun\.(?:update|updateMany|updateManyAndReturn)\(/g;

export function count(text) {
  const hits = [];
  for (const match of text.matchAll(RUN_WRITE)) {
    const open = match.index + match[0].length - 1;
    const args = balanced(text, open, "(", ")");
    if (args === undefined) continue;
    const data = objectAfter(args, "data");
    if (!data || !/(?:^|[{,\s])status\s*[:,}]/.test(data)) continue;
    const where = objectAfter(args, "where");
    // A `where` built elsewhere is not read here, but a write with no `where` at all is a hit.
    if (where === undefined && /(?:^|[{,\s])where\b/.test(args)) continue;
    if (where !== undefined && /(?:^|[{,\s])status\b/.test(where)) continue;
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
