export const message =
  "Do not use an inverted FlatList in mobile. Use non-inverted LegendList from @legendapp/list with alignItemsAtEnd and initialScrollAtEnd so chat scrolling and keyboard layout stay smooth on Fabric.";

export const include = ["apps/mobile/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

const INVERTED_FLATLIST = /<FlatList\b[\s\S]*?(?=\/?>)/g;

export function count(text) {
  const hits = [];
  for (const match of text.matchAll(INVERTED_FLATLIST)) {
    if (!/\binverted\b/.test(match[0])) continue;
    const line = text.slice(0, match.index).split("\n").length;
    hits.push({ line, text: match[0].split("\n")[0].trim() });
  }
  return hits;
}
