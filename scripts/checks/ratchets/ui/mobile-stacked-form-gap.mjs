import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Stacked SettingsGroups, TextInputs, and MenuPickers inside a vertical View or
 * ScrollView must be separated by a `gap` (or `rowGap`) on the container rather
 * than relying on per-child margins, so conditional fields never touch with 0px gap.
 */

export const message =
  "Give vertical View and ScrollView containers that stack multiple SettingsGroup, TextInput, or MenuPicker controls a `gap` (or `rowGap`) in their style / contentContainerStyle (or use SettingsScreen), instead of relying on per-child margins.";

export const include = ["apps/mobile/app/**/*.tsx", "apps/mobile/components/**/*.tsx"];

export const exclude = ["apps/mobile/components/settings/settings-group.tsx", "**/*.{test,spec}.*"];

const STACKED_CONTROLS = new Set(["SettingsGroup", "TextInput", "MenuPicker"]);
const CONTAINERS = new Set(["View", "ScrollView"]);

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Skip a string literal, template literal, or comment starting at `at`. */
function skipTrivia(text, at) {
  const ch = text[at];
  if (ch === '"' || ch === "'") {
    for (let i = at + 1; i < text.length; i += 1) {
      if (text[i] === "\\") i += 1;
      else if (text[i] === ch) return i + 1;
    }
    return text.length;
  }
  if (ch === "`") {
    for (let i = at + 1; i < text.length; i += 1) {
      if (text[i] === "\\") i += 1;
      else if (text[i] === "`") return i + 1;
    }
    return text.length;
  }
  if (ch === "/" && text[at + 1] === "/") {
    const nl = text.indexOf("\n", at + 2);
    return nl === -1 ? text.length : nl + 1;
  }
  if (ch === "/" && text[at + 1] === "*") {
    const end = text.indexOf("*/", at + 2);
    return end === -1 ? text.length : end + 2;
  }
  return at;
}

/** Return the index of the `>` closing the JSX opening tag starting at `from`. */
function tagEnd(text, from) {
  let depth = 0;
  for (let i = from + 1; i < text.length; i += 1) {
    const next = skipTrivia(text, i);
    if (next !== i) {
      i = next - 1;
      continue;
    }
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") depth -= 1;
    else if (text[i] === ">" && depth === 0) return i;
  }
  return text.length;
}

/** Extract the raw expression inside `prop={...}` on an opening tag. */
function propExpression(tag, propName) {
  const match = new RegExp(`\\b${propName}\\s*=\\s*\\{`).exec(tag);
  if (!match) return null;
  let depth = 0;
  const start = match.index + match[0].length - 1;
  for (let i = start; i < tag.length; i += 1) {
    const next = skipTrivia(tag, i);
    if (next !== i) {
      i = next - 1;
      continue;
    }
    if (tag[i] === "{") depth += 1;
    else if (tag[i] === "}" && --depth === 0) {
      return tag.slice(start + 1, i);
    }
  }
  return null;
}

/** Extract `{ key: { ... } }` blocks from `StyleSheet.create({ ... })` in source text. */
function parseStyleSheetEntries(text) {
  const entries = new Map();
  const re = /StyleSheet\.create\s*\(\s*\{/g;
  for (const match of text.matchAll(re)) {
    let i = match.index + match[0].length;
    let depth = 1;
    while (i < text.length && depth > 0) {
      const next = skipTrivia(text, i);
      if (next !== i) {
        i = next;
        continue;
      }
      if (depth === 1) {
        const keyMatch = /^\s*([A-Za-z_$][\w$]*)\s*:\s*\{/.exec(text.slice(i));
        if (keyMatch) {
          const key = keyMatch[1];
          const bodyStart = i + keyMatch[0].length;
          let bodyDepth = 1;
          let j = bodyStart;
          while (j < text.length && bodyDepth > 0) {
            const n = skipTrivia(text, j);
            if (n !== j) {
              j = n;
              continue;
            }
            if (text[j] === "{") bodyDepth += 1;
            else if (text[j] === "}") bodyDepth -= 1;
            j += 1;
          }
          entries.set(key, text.slice(bodyStart, j - 1));
          i = j;
          continue;
        }
      }
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") depth -= 1;
      i += 1;
    }
  }
  return entries;
}

const styleBodyCache = new Map();

function loadImportedStyles(text, file) {
  const combined = parseStyleSheetEntries(text);
  const importRe = /from\s+["'](\.[^"']*style[^"']*)["']/gi;
  for (const match of text.matchAll(importRe)) {
    const rel = match[1];
    const base = path.resolve(path.dirname(file), rel);
    const candidates = [base, `${base}.ts`, `${base}.tsx`];
    const resolved = candidates.find((candidate) => existsSync(candidate));
    if (!resolved) continue;
    let cached = styleBodyCache.get(resolved);
    if (!cached) {
      cached = parseStyleSheetEntries(readFileSync(resolved, "utf8"));
      styleBodyCache.set(resolved, cached);
    }
    for (const [k, v] of cached) {
      if (!combined.has(k)) combined.set(k, v);
    }
  }
  return combined;
}

const HAS_GAP = /\b(?:gap|rowGap)\s*:\s*(?!0\b)/;
const IS_ROW = /\bflexDirection\s*:\s*["']row(?:-reverse)?["']/;

function styleHasGapOrIsRow(expr, styleMap) {
  if (!expr) return false;
  if (HAS_GAP.test(expr) || IS_ROW.test(expr)) return true;
  for (const match of expr.matchAll(/\b(?:styles|[A-Za-z_$][\w$]*Styles)\.([A-Za-z_$][\w$]*)\b/g)) {
    const body = styleMap.get(match[1]);
    if (body && (HAS_GAP.test(body) || IS_ROW.test(body))) return true;
  }
  return false;
}

/**
 * Walk JSX tags in `text` and record direct stacked form controls per View / ScrollView.
 * Tracks ternary `?` / `:` branches inside `{ ... }` so mutually exclusive branches
 * contribute `max(consequent, alternate)` instead of summing both.
 */
function findUnspacedContainers(text, styleMap) {
  const hits = [];
  // Stack entries:
  // - { kind: "container", tag, start, hasGap, counts: { current, ... } }
  // - { kind: "opaque", tag } (e.g. SettingsGroup — its children are separated by hairlines)
  // - { kind: "other", tag }
  const stack = [];
  // Expression-level ternary tracking attached to the nearest container.
  const exprStack = [];

  const currentContainer = () => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].kind === "opaque") return null;
      if (stack[i].kind === "container") return stack[i];
    }
    return null;
  };

  const addControl = () => {
    const container = currentContainer();
    if (!container) return;
    const topExpr = exprStack.at(-1);
    if (topExpr && topExpr.container === container) {
      topExpr.branchCount += 1;
    } else {
      container.count += 1;
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const next = skipTrivia(text, i);
    if (next !== i) {
      i = next - 1;
      continue;
    }

    const ch = text[i];

    // Track ternary expressions inside JSX `{ ... }`
    if (ch === "{") {
      exprStack.push({
        container: currentContainer(),
        branches: [],
        branchCount: 0,
        inTernary: false,
      });
      continue;
    }
    if (ch === "?" && exprStack.length > 0 && text[i + 1] !== "." && text[i + 1] !== "?") {
      const top = exprStack.at(-1);
      top.inTernary = true;
      top.branches = [];
      top.branchCount = 0;
      continue;
    }
    if (ch === ":" && exprStack.length > 0) {
      const top = exprStack.at(-1);
      if (top.inTernary) {
        top.branches.push(top.branchCount);
        top.branchCount = 0;
      }
      continue;
    }
    if (ch === "}" && exprStack.length > 0) {
      const top = exprStack.pop();
      if (top.container) {
        let addedCount = top.branchCount;
        if (top.inTernary) {
          top.branches.push(top.branchCount);
          addedCount = Math.max(...top.branches);
        }
        const parentExpr = exprStack.at(-1);
        if (parentExpr && parentExpr.container === top.container) {
          parentExpr.branchCount += addedCount;
        } else {
          top.container.count += addedCount;
        }
      }
      continue;
    }

    if (ch !== "<") continue;

    // Closing tag `</Tag>`
    const closeMatch = /^<\/([A-Za-z_$][\w$.]*)\s*>/.exec(text.slice(i));
    if (closeMatch) {
      const tag = closeMatch[1];
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k].tag === tag) {
          const entry = stack.splice(k)[0];
          if (entry.kind === "container" && entry.count >= 2 && !entry.hasGap) {
            hits.push(entry.start);
          }
          break;
        }
      }
      i += closeMatch[0].length - 1;
      continue;
    }

    // Fragment `<>` or `</>` — pass through
    if (text.startsWith("<>", i) || text.startsWith("</>", i)) {
      i += text[i + 1] === "/" ? 2 : 1;
      continue;
    }

    // Opening tag `<Tag ...>`
    const openMatch = /^<([A-Z][\w$.]*)(?=[\s/><])/.exec(text.slice(i));
    if (!openMatch) continue;
    const tag = openMatch[1];
    const end = tagEnd(text, i);
    const fullTag = text.slice(i, end + 1);
    const selfClosing = fullTag.endsWith("/>");

    if (STACKED_CONTROLS.has(tag)) {
      addControl();
      if (!selfClosing && tag === "SettingsGroup") {
        stack.push({ kind: "opaque", tag });
      } else if (!selfClosing) {
        stack.push({ kind: "other", tag });
      }
    } else if (CONTAINERS.has(tag) && !selfClosing) {
      const prop = tag === "ScrollView" ? "contentContainerStyle" : "style";
      const expr = propExpression(fullTag, prop);
      const hasGap = styleHasGapOrIsRow(expr, styleMap);
      stack.push({ kind: "container", tag, start: i, hasGap, count: 0 });
    } else if (!selfClosing) {
      stack.push({ kind: "other", tag });
    }

    i = end;
  }

  return hits;
}

export function count(text, file) {
  if (!/<(SettingsGroup|TextInput|MenuPicker)\b/.test(text)) return [];
  const styleMap = loadImportedStyles(text, file);
  const lines = text.split("\n");
  return findUnspacedContainers(text, styleMap).map((index) => {
    const line = lineAt(text, index);
    return { line, text: (lines[line - 1] ?? "").trim() };
  });
}
