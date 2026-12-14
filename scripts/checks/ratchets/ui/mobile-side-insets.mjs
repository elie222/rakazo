/**
 * Screens and sheet modals in the mobile app must stay clear of side cutouts and
 * the iPhone Duo outer display's vertical status bar.
 */

export const message =
  "Apply horizontal safe-area insets so content stays clear of side cutouts and the iPhone Duo vertical status bar. Use useSideInsets() on screen scroll views/lists or useSheetPadding() on pageSheet/formSheet Modal roots (from apps/mobile/lib/layout/side-insets.ts).";

export const include = ["apps/mobile/app/**/*.tsx", "apps/mobile/components/**/*.tsx"];

export const exclude = [
  "apps/mobile/app/**/_layout.tsx",
  "apps/mobile/app/**/+*.tsx",
  "**/*.{test,spec}.*",
];

const HANDLES_SIDE_INSETS =
  /\b(?:useSideInsets|useSheetPadding)\s*\(|\binsets\.right\b|\bgutters\.right\b|\bcolumnInsets\.right\b/;

// A SafeAreaView with no `edges` prop protects all four sides, including left and right.
const FULL_SAFE_AREA = /<SafeAreaView(?![^>]*\bedges\s*=)[^>]*>/;

const SCROLL_CONTAINER = /<(ScrollView|FlatList|SectionList)\b/g;
const SAFE_AREA_HOOK = /\buseSafeAreaInsets\s*\(/g;
const SHEET_MODAL =
  /presentationStyle\s*=\s*(?:"(?:pageSheet|formSheet)"|\{[^}]*(?:pageSheet|formSheet)[^}]*\})/g;

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function lineText(lines, line) {
  return (lines[line - 1] ?? "").trim();
}

export function count(text, file) {
  if (HANDLES_SIDE_INSETS.test(text) || FULL_SAFE_AREA.test(text)) {
    return [];
  }

  const lines = text.split("\n");
  const hits = [];

  if (file.startsWith("apps/mobile/app/")) {
    for (const match of text.matchAll(SCROLL_CONTAINER)) {
      const line = lineAt(text, match.index);
      hits.push({ line, text: lineText(lines, line) });
      break;
    }
    if (hits.length === 0) {
      for (const match of text.matchAll(SAFE_AREA_HOOK)) {
        const line = lineAt(text, match.index);
        hits.push({ line, text: lineText(lines, line) });
        break;
      }
    }
  }

  for (const match of text.matchAll(SHEET_MODAL)) {
    const line = lineAt(text, match.index);
    if (!hits.some((hit) => hit.line === line)) {
      hits.push({ line, text: lineText(lines, line) });
    }
    break;
  }

  return hits;
}
