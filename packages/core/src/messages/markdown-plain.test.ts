import { expectLinearTime } from "@rakazo/contracts/test-timing";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  plainTextFromMarkdown,
  previewSnippet,
  textBoundary,
  truncatedPlainText,
  truncatePlainText,
} from "./markdown-plain.js";

describe("plainTextFromMarkdown", () => {
  it.each([
    ["## Weekly report ##\nReady to review.", "Weekly report Ready to review."],
    ["   ###\tTitle\t######## \t", "Title"],
    ["## ##\nAfter", "After"],
    ["## C#\nKeep C# and the tag #", "C# Keep C# and the tag #"],
    ["## Ticket #42 \t#", "Ticket #42"],
    ["## Keep # suffix", "Keep # suffix"],
    ["## Keep #\u00a0", "Keep #"],
    ["## Keep \\#", "Keep #"],
    ["## Keep `#`", "Keep #"],
    ["## Keep `a\nb` ##", "Keep a b ##"],
    ["## [Keep #](https://example.test)", "Keep #"],
    ["## Keep # <!-- note -->", "Keep #"],
    ["    ## Keep ##", "## Keep ##"],
    ["####### Keep ##", "####### Keep ##"],
    ["```\n## Keep ##\n```", "## Keep ##"],
  ])("strips only closing ATX markers in %j", (source, expected) => {
    expect(plainTextFromMarkdown(source)).toBe(expected);
  });

  it("does not remove a hash at a preview cut in the middle of heading text", () => {
    expect(plainTextFromMarkdown("## Note # continued", { maxSource: 9 })).toBe("Note #");
  });

  it("strips image markdown inside linked images", () => {
    expect(
      plainTextFromMarkdown(
        "[![Build status](https://cdn.example.test/badge.svg)](https://example.test)",
      ),
    ).toBe("Build status");
    expect(
      plainTextFromMarkdown(
        "[See ![icon](https://cdn.example.test/i.png) docs](https://example.test)",
      ),
    ).toBe("See icon docs");
  });

  it.each(["\n", "\r\n", "\r"])("handles Markdown line endings %j", (eol) => {
    const cases: Array<[string, string]> = [
      ["# Heading\n## Subheading", "Heading Subheading"],
      ["- first\n- second\n1. third", "first second third"],
      ["```ts\nconst x = 1;\n```\nAfter", "const x = 1; After"],
      ["| A | B |\n| --- | --- |\n| 1 | 2 |", "A, B 1, 2"],
    ];
    for (const [source, expected] of cases) {
      expect(plainTextFromMarkdown(source.replaceAll("\n", eol))).toBe(expected);
    }
  });

  it("normalizes mixed line endings before applying the preview bound", () => {
    expect(plainTextFromMarkdown("# A\r\n- B\r> C\n## D")).toBe("A B C D");
    expect(plainTextFromMarkdown("# A\r\n# B", { maxSource: 7 })).toBe("A B");
  });

  it("reads only a bounded preview of the source unless the caller raises the limit", () => {
    const long = `${"word ".repeat(2_000)}the end`;
    expect(plainTextFromMarkdown(long)).not.toContain("the end");
    expect(plainTextFromMarkdown(long, { maxSource: 20_000 })).toContain("the end");
  });

  it("does not rebuild the placeholder pattern for each escaped character", () => {
    const markerText = "\uE000".repeat(128);
    const source = `${markerText}${"\\*".repeat(128)} <_ops_@example.test>`;
    let compiledPatterns = 0;
    vi.stubGlobal(
      "RegExp",
      new Proxy(RegExp, {
        construct(target, args) {
          compiledPatterns += 1;
          return Reflect.construct(target, args);
        },
      }),
    );
    try {
      expect(plainTextFromMarkdown(source)).toBe(
        `${markerText}${"*".repeat(128)} _ops_@example.test`,
      );
      expect(compiledPatterns).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([
    "Saved monthly_sales_report.csv",
    "Set DATABASE_POOL_SIZE to 12",
    "Keep foo__bar__baz unchanged",
    "Open https://example.test/monthly_sales_report",
    "Email first_middle_last@example.test",
    "保留客户_月度_报告和équipe_nom_complet",
    "Keep cafe\u0301_nom_ unchanged",
  ])("preserves underscores inside words: %s", (text) => {
    expect(plainTextFromMarkdown(text)).toBe(text);
  });

  it("still removes underscore emphasis around identifiers and punctuation", () => {
    expect(
      plainTextFromMarkdown("_one_ __two__ ___three___ (_four_) __monthly_sales_report__"),
    ).toBe("one two three (four) monthly_sales_report");
  });

  it("removes nested underscore emphasis without changing identifiers", () => {
    expect(plainTextFromMarkdown("__bold _italic_ bold__")).toBe("bold italic bold");
    expect(plainTextFromMarkdown("__bold _italic___")).toBe("bold italic");
    expect(plainTextFromMarkdown("___bold__ italic_")).toBe("bold italic");
    expect(plainTextFromMarkdown("_italic __bold__ italic_ and __monthly_sales_report__")).toBe(
      "italic bold italic and monthly_sales_report",
    );
  });

  it("preserves a long sequence of unmatched underscore openers", () => {
    const text = "_word ".repeat(600).trim();
    expect(plainTextFromMarkdown(text)).toBe(text);
  });

  it.each(["_one_~~two~~", "~~one~~_two_", "_one_**two**", "**one**_two_"])(
    "removes adjacent formatting without changing delimiter boundaries: %s",
    (text) => expect(plainTextFromMarkdown(text)).toBe("onetwo"),
  );

  it("does not let HTML attribute underscores steal visible emphasis", () => {
    expect(plainTextFromMarkdown('_Open <a href="/_draft">report</a> now_')).toBe(
      "Open report now",
    );
    expect(plainTextFromMarkdown('_Open <a title=">_draft">report</a> now_')).toBe(
      "Open report now",
    );
    expect(plainTextFromMarkdown('<a title="> report')).toBe("report");
    expect(plainTextFromMarkdown('_See <a title="> now_')).toBe("See now");
    expect(plainTextFromMarkdown('See <a href="x>y" title="z')).toBe("See");
  });

  it.each([
    ["x = 2 * y + 3 * z", "x = 2 * y + 3 * z"],
    ["2 ** 3 ** 4", "2 ** 3 ** 4"],
    ["cost * 5 and 6* items", "cost * 5 and 6* items"],
    ["**total** = 2 * 3", "total = 2 * 3"],
    ["**bold**", "bold"],
    ["*it*", "it"],
    ["**bold** and *it*", "bold and it"],
    ["**a** * b", "a * b"],
    ["**a** **b**", "a b"],
  ])("keeps operators and strips only emphasis that is flanked: %s", (source, expected) => {
    expect(plainTextFromMarkdown(source)).toBe(expected);
  });

  it("keeps link labels and heading or list words", () => {
    expect(plainTextFromMarkdown("# Status\n- see [the report](https://example.com)")).toBe(
      "Status see the report",
    );
  });

  it("keeps the label of a link whose destination contains parentheses", () => {
    expect(plainTextFromMarkdown("See [docs](https://example.com/a_(b)) next")).toBe(
      "See docs next",
    );
    expect(plainTextFromMarkdown("![plot](https://example.com/a_(b_(c)))")).toBe("plot");
  });

  it("keeps a link label with nested brackets", () => {
    expect(plainTextFromMarkdown("See [the [inner] docs](https://example.com)")).toBe(
      "See the [inner] docs",
    );
    expect(plainTextFromMarkdown("see ![a [b] icon](img.png) here")).toBe("see a [b] icon here");
  });

  it("keeps CommonMark autolink text", () => {
    expect(plainTextFromMarkdown("<https://example.com>")).toBe("https://example.com");
    expect(plainTextFromMarkdown("Open <https://example.com/a_(b)> now")).toBe(
      "Open https://example.com/a_(b) now",
    );
    expect(plainTextFromMarkdown("<user@example.com>")).toBe("user@example.com");
  });

  it.each([
    ["<https://example.test/_draft_>", "https://example.test/_draft_"],
    ["<_ops_@example.test>", "_ops_@example.test"],
    ["<https://example.test/*draft*/~~old~~>", "https://example.test/*draft*/~~old~~"],
    ["**Contact** <_ops_@example.test> _today_", "Contact _ops_@example.test today"],
    ["_<https://example.test/_draft_>_", "https://example.test/_draft_"],
    ["<https://example.test/\\_draft\\_>", "https://example.test/_draft_"],
    ["`<https://example.test/_draft_>`", "<https://example.test/_draft_>"],
  ])("keeps autolink destinations literal: %s", (source, expected) => {
    expect(plainTextFromMarkdown(source)).toBe(expected);
  });

  it("keeps inline code contents", () => {
    expect(plainTextFromMarkdown("Use `pnpm test` first")).toBe("Use pnpm test first");
  });

  it("does not strip Markdown that lives inside code", () => {
    expect(plainTextFromMarkdown("Use `<tag>` here")).toBe("Use <tag> here");
    expect(plainTextFromMarkdown("Keep `*x*` and `[label](url)`")).toBe(
      "Keep *x* and [label](url)",
    );
    expect(plainTextFromMarkdown("```\nuse <https://example.com> and *y*\n```")).toBe(
      "use <https://example.com> and *y*",
    );
  });

  it("collapses a fenced block and surrounding prose to one line", () => {
    expect(plainTextFromMarkdown("Done.\n\n```ts\nconst x = 1;\n```\n\nShipped.")).toBe(
      "Done. const x = 1; Shipped.",
    );
  });

  it("closes a fence only on a matching run of the opener", () => {
    expect(plainTextFromMarkdown("````\n```\nstill in the fence\n````")).toBe(
      "``` still in the fence",
    );
    expect(plainTextFromMarkdown("```\na ``` b\n```")).toBe("a ``` b");
    expect(plainTextFromMarkdown("~~~~\ncode with ~~~\nstill\n~~~~")).toBe("code with ~~~ still");
  });

  it("keeps a short unclosed fence literal", () => {
    expect(plainTextFromMarkdown("```\n*bold*")).toBe("``` bold");
    // Not truncated, so the opener stays text and emphasis after it still strips.
    expect(plainTextFromMarkdown("```x\nstill **bold**")).toBe("```x still bold");
  });

  it("still closes a fence that ends inside a long reply", () => {
    const source = "```\nkeep *stars*\n```\n**after** " + "z".repeat(6_000);
    const preview = plainTextFromMarkdown(source);
    expect(preview.startsWith("keep *stars* after")).toBe(true);
    expect(preview).not.toContain("```");
    expect(preview).not.toContain("**");
  });

  it("preserves a code block when the preview cap cuts off its closing fence", () => {
    const source =
      "```ts\nkeep *stars* and <tag> and | a | b |\n" + "y".repeat(6_000) + "\n```\nAFTER";
    const preview = plainTextFromMarkdown(source);
    expect(preview.startsWith("keep *stars* and <tag> and | a | b |")).toBe(true);
    expect(preview).not.toContain("```");
    expect(preview).not.toContain("AFTER");
    expect(preview).toContain("<tag>");
    expect(preview).toContain("| a | b |");
  });

  it("does not spend the preview cap on leading whitespace", () => {
    expect(plainTextFromMarkdown(`${" \n".repeat(8_000)}**hello**`)).toBe("hello");
    expect(plainTextFromMarkdown(`${" ".repeat(8_000)}\`*x*\``)).toBe("*x*");
  });

  it("bounds work on a long run of unclosed fences", () => {
    const source = `${"```x\n".repeat(100_000)}TAIL_MARKER`;
    expectLinearTime(() =>
      expect(plainTextFromMarkdown(source, { maxSource: source.length })).toContain("TAIL_MARKER"),
    );
    const preview = plainTextFromMarkdown(source);
    expect(preview).not.toContain("TAIL_MARKER");
    expect(preview.length).toBeLessThan(4_096);
    expect(preview.startsWith("```x")).toBe(true);
  });

  it("still finds a later link after many unmatched brackets", () => {
    const noise = "[".repeat(2_000);
    expect(plainTextFromMarkdown(`${noise} see [docs](https://example.com/a_(b))`)).toBe(
      `${noise} see docs`,
    );
  });

  it("does not treat existing private-use characters as code placeholders", () => {
    expect(plainTextFromMarkdown("\uE0000\uE000 keep `*x*`")).toBe("\uE0000\uE000 keep *x*");
    const noise = "\uE000".repeat(2_000);
    expect(plainTextFromMarkdown(`${noise} keep \`*x*\``)).toBe(`${noise} keep *x*`);
  });

  it("keeps backslash-escaped punctuation as literal text", () => {
    expect(plainTextFromMarkdown("Use \\*literal\\*")).toBe("Use *literal*");
  });

  it("keeps escaped punctuation literal inside code spans", () => {
    expect(plainTextFromMarkdown("Run `\\*x\\*` verbatim")).toBe("Run \\*x\\* verbatim");
    expect(plainTextFromMarkdown("| `a\\|b` | `\\*c` |\n| --- | --- |\n| 1 | 2 |")).toBe(
      "a\\|b, \\*c 1, 2",
    );
  });

  it("does not let a round-tripped autolink impersonate a payload token", () => {
    // The URL restores literal mark characters; without re-tokenizing them the
    // stashed payload would contain E02E0 — a reference to itself — and
    // restoring it would recurse forever.
    expect(plainTextFromMarkdown("\\* <https://x/2>")).toBe("* https://x/2");
  });

  it("protects escapes well past the old payload cap", () => {
    const noise = "\\*".repeat(300);
    expect(plainTextFromMarkdown(`${noise}\n| a\\|b | c |`)).toBe(`${"*".repeat(300)} a|b, c`);
  });

  it("flattens table rows and drops separator rows", () => {
    expect(plainTextFromMarkdown("| Name | Value |\n| --- | ---: |\n| Alice | 5 |")).toBe(
      "Name, Value Alice, 5",
    );
  });

  it("drops a bare separator row", () => {
    expect(plainTextFromMarkdown("Totals\n\n| --- | --- |\n\nDone")).toBe("Totals Done");
  });

  it("flattens cell contents before stripping their formatting", () => {
    expect(plainTextFromMarkdown("| **bold** | `x|y` | [docs](https://example.test) |")).toBe(
      "bold, x|y, docs",
    );
  });

  it("flattens tables that omit outer pipes", () => {
    expect(plainTextFromMarkdown("Name | Value\n--- | ---\nAlice | 5")).toBe(
      "Name, Value Alice, 5",
    );
  });

  it("keeps dash-only cells once the table has begun", () => {
    expect(plainTextFromMarkdown("| a | b |\n| --- | --- |\n| - | - |\n| 1 | 2 |")).toBe(
      "a, b -, - 1, 2",
    );
  });

  it("does not treat a colon-only row as a delimiter", () => {
    // `| : |` lacks the hyphen every GFM delimiter cell needs — it is content.
    expect(plainTextFromMarkdown("a | b\n| : |")).toBe("a | b :");
  });

  it("ends the table at quote, list, and break lines instead of absorbing them", () => {
    expect(plainTextFromMarkdown("| a |\n| - |\n> keep a | b")).toBe("a keep a | b");
    expect(plainTextFromMarkdown("| a |\n| - |\n- x | y")).toBe("a x | y");
    expect(plainTextFromMarkdown("| a |\n| - |\n---\nb | c")).toBe("a b | c");
  });

  it("still flattens a quoted stand-alone table row", () => {
    expect(plainTextFromMarkdown("> | q | r |")).toBe("q, r");
  });

  it("treats a marked separator row as syntax, not cells", () => {
    expect(plainTextFromMarkdown("> | --- |")).toBe("");
    expect(plainTextFromMarkdown("- | --- |")).toBe("");
    expect(plainTextFromMarkdown("| a | b |\n| --- | --- |\n> | --- | --- |\n| c | d |")).toBe(
      "a, b c, d",
    );
  });

  it("keeps separator-shaped lines inside fenced code", () => {
    expect(plainTextFromMarkdown("```\n|---|\n```")).toBe("|---|");
    expect(plainTextFromMarkdown("| a |\n| - |\n```\nx | y\n```")).toBe("a x | y");
  });

  it("splits rows on real pipes around escapes and unmatched backticks", () => {
    expect(plainTextFromMarkdown("| a\\|b | c |\n| - | - |")).toBe("a|b, c");
    expect(plainTextFromMarkdown("| `a | b |")).toBe("`a, b");
  });

  it("keeps escaped asterisks literal inside table cells", () => {
    // Android parity: \* must survive as "*" past the emphasis strips.
    expect(plainTextFromMarkdown("| \\*x\\* | y |\n| - | - |")).toBe("*x*, y");
  });

  it("strips ordered list markers in both styles", () => {
    // Android parity: `1)` is a list marker like `1.` — a shared fix.
    expect(plainTextFromMarkdown("1. first\n2) second")).toBe("first second");
    expect(plainTextFromMarkdown("  3) third")).toBe("third");
    // No space after the marker keeps the digits as text.
    expect(plainTextFromMarkdown("1)st place")).toBe("1)st place");
  });

  it("strips quote markers without a space and indented headings", () => {
    // Android parity: `>x` is a quote and `  ## h` is a heading there.
    expect(plainTextFromMarkdown(">hello")).toBe("hello");
    expect(plainTextFromMarkdown("   ## Title")).toBe("Title");
    expect(plainTextFromMarkdown("| a |\n| - |\n>b | c")).toBe("a b | c");
  });

  it("leaves mid-sentence pipes alone", () => {
    expect(plainTextFromMarkdown("either a | b or c")).toBe("either a | b or c");
    expect(plainTextFromMarkdown("a | b")).toBe("a | b");
  });

  it("returns empty when only markers remain", () => {
    expect(plainTextFromMarkdown("")).toBe("");
    expect(plainTextFromMarkdown("   **a**   ")).toBe("a");
    expect(plainTextFromMarkdown("   **  **   ")).toBe("");
    expect(plainTextFromMarkdown("****")).toBe("");
  });
});

describe("truncatedPlainText", () => {
  it("strips markers before cutting the preview", () => {
    expect(truncatedPlainText("Created **Projects-CoS** as a **Project**", 28)).toBe(
      "Created Projects-CoS as a Pr",
    );
    expect(truncatedPlainText("Created **Projects-CoS** as a **Project**", 28)).not.toContain("*");
  });

  it("does not split a supplementary character at the cut", () => {
    const preview = truncatedPlainText(`${"a".repeat(179)}\u{1F600}b`, 180);
    expect(preview).toBe("a".repeat(179));
    expect(preview).not.toMatch(/[\uD800-\uDFFF]/);
  });
});

describe("plainTextFromMarkdown comparison signs", () => {
  it("keeps spaced comparisons on both sides", () => {
    expect(plainTextFromMarkdown("If 1 < 2 and 3 > 2 then ok")).toBe("If 1 < 2 and 3 > 2 then ok");
  });

  it("keeps less-or-equal and greater-or-equal", () => {
    expect(plainTextFromMarkdown("keep <= 10 and >= 2")).toBe("keep <= 10 and >= 2");
  });

  it("keeps a less-than followed directly by a digit", () => {
    expect(plainTextFromMarkdown("1 <2 and 3> 4")).toBe("1 <2 and 3> 4");
  });

  it("keeps unspaced comparisons that look like tags", () => {
    expect(plainTextFromMarkdown("Check a<b+1 and c>d")).toBe("Check a<b+1 and c>d");
    expect(plainTextFromMarkdown("x<y && z>0")).toBe("x<y && z>0");
  });

  it("still strips real tags", () => {
    expect(plainTextFromMarkdown("Use <b>bold</b> now")).toBe("Use bold now");
  });

  it("still strips comments", () => {
    expect(plainTextFromMarkdown("a <!-- note --> b")).toBe("a b");
  });
});

describe("plainTextFromMarkdown HTML comments", () => {
  it.each([
    "a <!-- x > hidden --> b",
    "a <!-- x > hidden\nmore --> b",
    "a <!-- an unmatched ' quote > hidden --> b",
    "a <!-- <b>hidden</b> --> b",
    "a <!-- x > hidden --> <!-- more > hidden --> b",
  ])("removes the complete comment in %s", (source) => {
    expect(plainTextFromMarkdown(source)).toBe("a b");
  });

  it.each(["a <!-- hidden", "a <!-- x > hidden"])("hides an unfinished comment in %s", (source) => {
    expect(plainTextFromMarkdown(source)).toBe("a");
  });

  it("keeps comments written as literal code or escaped text", () => {
    expect(plainTextFromMarkdown("`<!-- x > hidden -->`")).toBe("<!-- x > hidden -->");
    expect(plainTextFromMarkdown("\\<!-- x > hidden -->")).toBe("<!-- x > hidden -->");
  });
});

describe("plain text truncation properties", () => {
  const characters = [
    "a",
    " ",
    "\n",
    "e\u0301",
    "😀",
    "𠮷",
    "👨\u200d👩\u200d👧",
    "🇮🇱",
    "क्\u200dष",
    "葛\u{e0100}",
  ];
  const text = fc.array(fc.constantFrom(...characters), { maxLength: 40 }).map((c) => c.join(""));
  const markdown = fc
    .array(
      fc.constantFrom(...characters, "**", "_", "`", "~~", "[", "](", ")", "<b>", "|", "\\", "# "),
      { maxLength: 40 },
    )
    .map((pieces) => pieces.join(""));
  const LONE_SURROGATE = /[\ud800-\udfff]/u;

  it("cuts text to a prefix within the limit, giving up at most one unit to keep a surrogate pair whole", () => {
    fc.assert(
      fc.property(text, fc.nat(100), (text, limit) => {
        const cut = truncatePlainText(text, limit);
        expect(text.startsWith(cut)).toBe(true);
        expect(cut.length).toBeLessThanOrEqual(limit);
        expect(cut).not.toMatch(LONE_SURROGATE);
        if (text.length <= limit) expect(cut).toBe(text);
        else expect(cut.length).toBeGreaterThanOrEqual(limit - 1);
      }),
      { seed: 42, numRuns: 200 },
    );
  });

  it("places a boundary at the offset or one unit earlier, leaving whole characters on both sides", () => {
    fc.assert(
      fc.property(text, fc.nat(100), (text, at) => {
        const offset = Math.min(at, text.length);
        const boundary = textBoundary(text, offset);
        expect([0, 1]).toContain(offset - boundary);
        expect(text.slice(0, boundary)).not.toMatch(LONE_SURROGATE);
        expect(text.slice(boundary)).not.toMatch(LONE_SURROGATE);
        expect(textBoundary(text, boundary)).toBe(boundary);
      }),
      { seed: 42, numRuns: 200 },
    );
  });

  it("previews any Markdown within the limit without half a character", () => {
    fc.assert(
      fc.property(markdown, fc.nat(100), (markdown, limit) => {
        const preview = truncatedPlainText(markdown, limit);
        expect(preview.length).toBeLessThanOrEqual(limit);
        expect(preview).not.toMatch(LONE_SURROGATE);
        expect(plainTextFromMarkdown(markdown).startsWith(preview)).toBe(true);
      }),
      { seed: 42, numRuns: 200 },
    );
  });
});

describe("plainTextFromMarkdown task markers and entities", () => {
  it.each([
    ["- [ ] todo item", "todo item"],
    ["- [x] done", "done"],
    ["* [X] done", "done"],
    ["1. [ ] first", "first"],
    ["- [ ] a\n- [x] b", "a b"],
    ["- [link](https://example.com)", "link"],
    ["- [ ]", ""],
    ["Remember [ ] not a task", "Remember [ ] not a task"],
    ["[ ] no list marker", "[ ] no list marker"],
    ["- [y] not a task", "[y] not a task"],
  ])("previews %j as %j", (source, preview) => {
    expect(plainTextFromMarkdown(source)).toBe(preview);
  });

  it.each([
    ["Tom &amp; Jerry &lt;3", "Tom & Jerry <3"],
    ["caf&#233; &#x1F600;", "café 😀"],
    ["&lt;b&gt;not a tag&lt;/b&gt;", "<b>not a tag</b>"],
    ["a &unknown; b", "a &unknown; b"],
    ["`&amp;` stays", "&amp; stays"],
    ["```\n&lt;\n```", "&lt;"],
    ["&#xE000;0&#xE000; end", "\uE000" + "0" + "\uE000 end"],
  ])("previews %j as %j", (source, preview) => {
    expect(plainTextFromMarkdown(source)).toBe(preview);
  });
});

describe("previewSnippet", () => {
  it("preserves the address in an autolink snippet", () => {
    expect(previewSnippet("Contact <_ops_@example.test> **today**")).toBe(
      "Contact _ops_@example.test today",
    );
  });
  it("preserves identifiers in last-message previews", () => {
    expect(previewSnippet("Updated **DATABASE_POOL_SIZE**")).toBe("Updated DATABASE_POOL_SIZE");
  });
  it("keeps a short last message as a single plain line", () => {
    expect(previewSnippet("venue booked, contract sent")).toBe("venue booked, contract sent");
  });

  it("strips markdown and collapses a long last message to the first words", () => {
    const lastMessage = [
      "Done! ✅",
      "",
      "The inbox is **completely empty** and those drafts were **permanently deleted**.",
      "",
      "- 🗓️ **alex@example.com**",
      "- follow-up parked",
      "",
      "No data was lost.",
    ].join("\n");

    expect(previewSnippet(lastMessage)).toBe(
      "Done! ✅ The inbox is completely empty and those drafts were permanently",
    );
  });

  it("turns links, lists, and headings into readable words", () => {
    expect(previewSnippet("# Status\n- see [the report](https://example.com)")).toBe(
      "Status see the report",
    );
  });

  it("returns an empty snippet when there is no message text", () => {
    expect(previewSnippet("")).toBe("");
    expect(previewSnippet("   **  **   ")).toBe("");
  });
});

describe("plainTextFromMarkdown on text made to be slow", () => {
  it.each([
    ["unclosed bold", "**a "],
    ["an address that never ends", "@a."],
    ["fences that only another kind closes", "~~~x\n```\n"],
  ])("reads %s in one pass", (_name, part) => {
    const source = `<${part.repeat(Math.ceil(95_000 / part.length))} TAIL_MARKER`;
    for (const drawAddress of [undefined, (address: string) => address])
      expectLinearTime(() => plainTextFromMarkdown(source, { maxSource: Infinity, drawAddress }));
  });

  it("reads a whole message with many unclosed tags in one pass", () => {
    const tail = "x <a y ".repeat(Math.ceil(300_000 / 7));
    expectLinearTime(() =>
      expect(plainTextFromMarkdown(`a <b> c ${tail}`, { maxSource: Infinity })).toBe(
        `a c ${tail.trim()}`,
      ),
    );
  });

  it("reads links nested past any call stack", () => {
    const source = `${"[".repeat(20_000)}deep${"](x)".repeat(20_000)}`;
    expect(plainTextFromMarkdown(source, { maxSource: Infinity })).toBe("deep");
  });
});
