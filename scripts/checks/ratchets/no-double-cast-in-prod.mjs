export const message =
  "Avoid `as unknown as` in production code: it bypasses Biome's noExplicitAny ban. Narrow with a type guard, refine the callee's parameter type, or isolate an unavoidable third-party boundary cast in one typed helper.";

export const include = ["{apps,packages}/**/*.{ts,tsx,mts,cts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "packages/testkit/**",
  "apps/exact/**",
  "apps/web/e2e/**",
];

// Strip comments and string literals while keeping line numbers intact so prose is never flagged.
function stripCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += " ";
      i += 1;
      // JS/TS single- and double-quoted strings cannot span an unescaped newline; stopping at \n
      // prevents apostrophes in JSX text (e.g. "Don't") from swallowing subsequent code.
      while (i < source.length && source[i] !== quote && source[i] !== "\n") {
        if (source[i] === "\\" && source[i + 1] !== "\n") {
          out += "  ";
          i += 2;
          continue;
        }
        out += " ";
        i += 1;
      }
      if (i < source.length && source[i] === quote) {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      // Blank template literal text while keeping `${ ... }` expressions intact.
      out += " ";
      i += 1;
      while (i < source.length && source[i] !== "`") {
        if (source[i] === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          out += "  ";
          i += 2;
          let depth = 1;
          while (i < source.length && depth > 0) {
            if (source[i] === "{") depth += 1;
            else if (source[i] === "}") depth -= 1;
            out += depth === 0 ? " " : source[i];
            i += 1;
          }
          continue;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < source.length) {
        out += " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const DOUBLE_CAST = /\bas\s+unknown\s*\)?\s*as\b/g;

export function count(text) {
  const cleaned = stripCommentsAndStrings(text);
  const lines = text.split("\n");
  const hits = [];
  for (const match of cleaned.matchAll(DOUBLE_CAST)) {
    const line = cleaned.slice(0, match.index).split("\n").length;
    hits.push({ line, text: (lines[line - 1] ?? "").trim() });
  }
  return hits;
}
