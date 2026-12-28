import { expect, it } from "vitest";
import type { NativeMathStreamState } from "./native-math";
import { formatNativeMathMarkdown, formatNativeMathStreaming } from "./native-math";

it("renders inline and display TeX expressions into readable Unicode", () => {
  expect(formatNativeMathMarkdown("Use $x_i^2 + \\alpha \\leq \\beta$ here.")).toBe(
    "Use xᵢ² + α ≤ β here.",
  );
  expect(formatNativeMathMarkdown(String.raw`Use \(\frac{a + b}{2} \in \mathbb{R}\) here.`)).toBe(
    "Use (a + b)/2 ∈ ℝ here.",
  );
  expect(formatNativeMathMarkdown(String.raw`\[\sqrt[3]{x} + \hat{y}\]`)).toBe(
    "\n\n> ∛x + y\u0302\n\n",
  );
  expect(
    formatNativeMathMarkdown(String.raw`Use $\frac{1}{\frac{a}{b}}$ and $\frac{\frac{a}{b}}{c}$.`),
  ).toBe("Use 1/(a/b) and (a/b)/c.");
  expect(formatNativeMathMarkdown("$$\n\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}\n$$")).toBe(
    "\n\n> (1, 2; 3, 4)\n\n",
  );
});

it("escapes markdown-sensitive math characters inside inline formulas", () => {
  expect(formatNativeMathMarkdown("Norm $|x| * |y|$ and $a_{foo}$")).toBe(
    "Norm ∣x∣ ∗ ∣y∣ and a₍foo₎",
  );
});

it("preserves prices, shell variables, escaped brackets, code, and unclosed equations", () => {
  const literals = [
    "Prices are $5 and $10.",
    "5$, 10$ and $HOME/$USER.",
    "Pizza ($$) or Sushi ($$) and $$ or $$.",
    String.raw`See \[1\] and [\[2\]](https://example.test) and [\[x^2\]](https://example.test).`,
    String.raw`- \[ \]`,
    "`$x^2$`\n\n```\n$$\nx^2\n$$\n```",
    "    $x^2$\n\n\t\\(a + b\\)",
    "Previous paragraph.\n\n$$\n\\frac{1}{2}\n",
  ];
  for (const text of literals) {
    expect(formatNativeMathMarkdown(text)).toBe(text);
  }
});

it("formats inline bracket display math while ignoring non-math bracket escapes", () => {
  const out = formatNativeMathMarkdown(String.raw`See \[1\]. Result: \[x^2 + y^2 = z^2\].`);
  expect(out).toContain(String.raw`See \[1\].`);
  expect(out).toContain("> x² + y² = z²");
});

it("handles nested blockquote fences and long repeated quote prefixes in linear time", () => {
  const quotedFence = "> > ```\n> > $x^2$\n> > ```";
  expect(formatNativeMathMarkdown(quotedFence)).toBe(quotedFence);

  const pathological = `${">\t".repeat(10_000)}not a fence`;
  expect(formatNativeMathMarkdown(pathological)).toBe(pathological);
});

it("formats math in indented list continuation paragraphs while keeping indented list code raw", () => {
  expect(formatNativeMathMarkdown("- Item\n\n    $x^2$")).toBe("- Item\n\n    x²");
  expect(formatNativeMathMarkdown("1. Item\n\n    $x^2$")).toBe("1. Item\n\n    x²");
  expect(formatNativeMathMarkdown("- Item\n\n      $x^2$")).toBe("- Item\n\n      $x^2$");
  expect(formatNativeMathMarkdown("1. ~~~\n\n    $x^2$\n   ~~~")).toBe(
    "1. ~~~\n\n    $x^2$\n   ~~~",
  );
  expect(formatNativeMathMarkdown("- ~~~\n  literal\n\n~~~\n$x^2$\n~~~")).toBe(
    "- ~~~\n  literal\n\n~~~\n$x^2$\n~~~",
  );
  expect(formatNativeMathMarkdown("> ```\n> literal\n\n```\n$x^2$\n```")).toBe(
    "> ```\n> literal\n\n```\n$x^2$\n```",
  );
  expect(formatNativeMathMarkdown("- Item\n\nParagraph\n\n    $x^2$")).toBe(
    "- Item\n\nParagraph\n\n    $x^2$",
  );
});

it("bounds recursion depth for deeply nested math groups without throwing", () => {
  const deepBraces = `\\[${"{".repeat(1500)}x^2${"}".repeat(1500)}\\]`;
  expect(formatNativeMathMarkdown(deepBraces)).toContain("x^2");

  const deepFrac = `\\[${"\\frac{1}{".repeat(300)}x${"}".repeat(300)}\\]`;
  expect(() => formatNativeMathMarkdown(deepFrac)).not.toThrow();
});

it("handles long sequences of unmatched inline delimiters in linear time", () => {
  const unmatchedParens = "\\(".repeat(40_000);
  expect(formatNativeMathMarkdown(unmatchedParens)).toBe(unmatchedParens);

  const nestedOpener = String.raw`\(foo \(x^2\)`;
  expect(formatNativeMathMarkdown(nestedOpener)).toBe(String.raw`\(foo x²`);

  // Long single-line repeated unclosed $$ / \[ / $ openers must stay linear without O(n^2) line scans.
  const unmatchedDoubleDollars = "$$a ".repeat(10_000);
  expect(formatNativeMathMarkdown(unmatchedDoubleDollars)).toBe(unmatchedDoubleDollars);

  const unmatchedBracketsWithTailClose = `${"\\[a".repeat(10_000)}${"x".repeat(30_000)}\\]`;
  expect(formatNativeMathMarkdown(unmatchedBracketsWithTailClose)).toBe(
    unmatchedBracketsWithTailClose,
  );

  const unmatchedDollars = `$a${"x".repeat(80_000)}`;
  expect(formatNativeMathMarkdown(unmatchedDollars)).toBe(unmatchedDollars);

  const repeatedListMarkers = `${"- ".repeat(40_000)}x ~ $x^2$`;
  expect(formatNativeMathMarkdown(repeatedListMarkers)).toBe(`${"- ".repeat(40_000)}x ~ x²`);
});

it("bypasses math formatting above the 120KB circuit breaker", () => {
  const oversized = `${"a".repeat(120_000)} $x^2$`;
  expect(formatNativeMathMarkdown(oversized)).toBe(oversized);

  const streamState = formatNativeMathStreaming(oversized, undefined);
  expect(streamState.lastFormatted).toBe(oversized);
});

it("matches full-document formatting when streaming incrementally across paragraphs, fences, and multiline math", () => {
  const docs = [
    [
      "Intro paragraph with inline $\\alpha + \\beta = \\gamma$ and enough prose to cross the incremental prefix threshold cleanly.",
      "Second paragraph explaining the derivation in detail so the prefix advances past completed blocks while keeping later paragraphs live.",
      "\\[\n\\sum_{k=1}^{n} \\frac{x_k^2}{\\sigma_k^2}\n\n\\leq C\n\\]",
      "```ts\nconst price = '$x^2$';\n\nconst other = '$$y^2$$';\n```",
      "\\[x^2 + y^2 = z^2\\]",
      "Final plain paragraph without further equations, plus a literal price $100.\n\n\nExtra spacing after blank lines.",
    ].join("\n\n"),
    [
      "Plain opening paragraph without math delimiters that is long enough to exceed the incremental prefix threshold on its own before equations appear.",
      "Second plain paragraph still without math so prefix freezing runs prior to seeing any delimiters.",
      "Then math arrives: $f(x) = \\sqrt{x^2 + 1}$ and $$E = mc^2$$.",
      "- List item with `inline $code$`\n\n    $a_1 + a_2$",
      "Closing top-level paragraph.",
    ].join("\n\n"),
  ];

  for (const doc of docs) {
    let state: NativeMathStreamState | undefined;
    for (let end = 1; end <= doc.length; end += 17) {
      const chunk = doc.slice(0, end);
      state = formatNativeMathStreaming(chunk, state);
      expect(state.lastFormatted).toBe(formatNativeMathMarkdown(chunk));
    }
    state = formatNativeMathStreaming(doc, state);
    expect(state.lastFormatted).toBe(formatNativeMathMarkdown(doc));
    expect(state.rawPrefix.length).toBeGreaterThan(0);
  }
});
