export const message =
  "Do not mirror an imported constant back to its literal value in a unit test. Test behavior that uses the constant instead.";

export const include = ["{packages,apps}/**/*.test.{ts,tsx}"];

const importBlock = /import\s+\{([^}]+)\}\s+from\s+["'][^"']+["']/g;
const allCaps = /^[A-Z][A-Z0-9_]{2,}$/;
const constExpect =
  /\bexpect\(\s*([A-Z][A-Z0-9_]{2,})\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*(?:["'`[{]|-?\d|true\b|false\b|null\b|undefined\b)/g;

export function count(text) {
  const imported = new Set();
  for (const match of text.matchAll(importBlock)) {
    for (const part of match[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        .trim();
      if (allCaps.test(name)) imported.add(name);
    }
  }
  if (imported.size === 0) return [];
  const lines = text.split("\n");
  const hits = [];
  for (const match of text.matchAll(constExpect)) {
    if (!imported.has(match[1])) continue;
    const line = text.slice(0, match.index).split("\n").length;
    hits.push({ line, text: lines[line - 1].trim() });
  }
  return hits;
}
