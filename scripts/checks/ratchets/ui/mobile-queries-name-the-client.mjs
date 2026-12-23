export const message =
  'The mobile app has no QueryClientProvider, so a query hook that names no client throws "No QueryClient set" when its screen renders. Pass the app\'s client as the last argument, useQuery(options, queryClient), with queryClient from apps/mobile/lib/query/query.ts.';

export const include = ["apps/mobile/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

const QUERY_HOOK = /\buse(?:Infinite)?Query\s*(?:<[^()]*>)?\(/g;

export function count(text) {
  const hits = [];
  for (const match of text.matchAll(QUERY_HOOK)) {
    const args = balanced(text, match.index + match[0].length - 1);
    if (args === undefined || /(?:^|,)\s*queryClient\s*,?\s*$/.test(args)) continue;
    hits.push({
      line: text.slice(0, match.index).split("\n").length,
      text: text
        .slice(text.lastIndexOf("\n", match.index - 1) + 1)
        .split("\n", 1)[0]
        .trim(),
    });
  }
  return hits;
}

function balanced(text, open) {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && --depth === 0) return text.slice(open + 1, index);
  }
  return undefined;
}
