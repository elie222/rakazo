export const message =
  "Do not use React Native's uncached Image directly in mobile screens. Use CachedImage (backed by expo-image with memory-disk caching) from apps/mobile/components/ui/cached-image.tsx.";

export const include = ["apps/mobile/{app,components}/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*", "apps/mobile/components/ui/cached-image.tsx"];

const RN_IMAGE_IMPORT =
  /import\s+\{[^}]*\bImage\b(?:\s+as\s+(\w+))?[^}]*\}\s+from\s+["']react-native["']/;

export function count(text) {
  const match = text.match(RN_IMAGE_IMPORT);
  if (!match) return [];
  const name = match[1] ?? "Image";
  const usage = new RegExp(`<${name}\\b`, "g");
  const hits = [];
  for (const tag of text.matchAll(usage)) {
    const line = text.slice(0, tag.index).split("\n").length;
    hits.push({ line, text: text.split("\n")[line - 1].trim() });
  }
  return hits;
}
