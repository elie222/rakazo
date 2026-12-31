export const message =
  "Do not hand-roll a timeout with Promise.race and setTimeout. Use withAbort(promise, requestDeadline(ms, message, signal).signal) or settleWithTimeout(promise, ms) from @rakazo/core.";

export const include = [
  "{packages/{adapters,core,db,auth,memory,logging,chat-ui,testkit},apps/{api,worker,desktop,web,mobile},infra/sandboxes/supervisor,infra/updater}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}",
];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
  "packages/core/src/primitives/async.ts",
];

const RACE = /\bPromise\.race\(/g;
// A local variable whose initializer builds a Promise wrapping setTimeout.
const TIMER_PROMISE_VAR =
  /\b(?:const|let|var)\s+(\w+)\s*(?::[^=;{}]+)?=\s*new\s+Promise(?:<[^>]*>)?\([\s\S]{0,400}?\bsetTimeout\(/g;

/**
 * Flags `Promise.race(...)` calls whose raced arguments include `setTimeout(` inline or reference a
 * local timer-promise variable defined in the same file.
 */
export function count(text) {
  if (!text.includes("Promise.race(") || !text.includes("setTimeout(")) return [];
  const variables = [...text.matchAll(TIMER_PROMISE_VAR)].map((match) => match[1]);
  const timeoutRef = new RegExp(
    [String.raw`\bsetTimeout\(`, ...variables.map((name) => String.raw`(?<![.\w$])${name}\b`)].join(
      "|",
    ),
  );
  const hits = [];
  for (const match of text.matchAll(RACE)) {
    const open = match.index + match[0].length;
    if (!timeoutRef.test(text.slice(open, closingParen(text, open)))) continue;
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    const lineEnd = text.indexOf("\n", match.index);
    hits.push({
      line: text.slice(0, match.index).split("\n").length,
      text: text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim(),
    });
  }
  return hits;
}

function closingParen(text, open) {
  let depth = 1;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    else if (text[at] === ")" && --depth === 0) return at;
  }
  return text.length;
}
