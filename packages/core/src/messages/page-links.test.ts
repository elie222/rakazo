import type { MessageBlock } from "@rakazo/contracts";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import {
  marksAsLinks,
  marksAsWords,
  newestPageCards,
  pageCardSuperseded,
  pageLinksAsTitles,
  pageReply,
  pageReplyTargetId,
  uniquePages,
} from "./page-links.js";

describe("pageLinksAsTitles", () => {
  it("reads page links as their titles, leaving other, escaped and code links as written", () => {
    expect(
      pageLinksAsTitles(
        "I made a [Test dashboard](page:cm1) and [Q3 \\[draft\\]](page:p_2-x). See [docs](https://example.com) or [x](page:bad id).",
      ),
    ).toBe(
      "I made a Test dashboard and Q3 [draft]. See [docs](https://example.com) or [x](page:bad id).",
    );
    expect(pageLinksAsTitles("not a link: \\[a](page:b) but [c](page:d)")).toBe(
      "not a link: \\[a](page:b) but c",
    );
    expect(
      pageLinksAsTitles(
        "Use `[a](page:p1)` or ``[b](page:p2)``, see [c](page:p3).\n```md\n[d](page:p4)\n```\nand [e](page:p5) ` [f](page:p6)",
      ),
    ).toBe("Use `[a](page:p1)` or ``[b](page:p2)``, see c.\n```md\n[d](page:p4)\n```\nand e ` f");
    expect(pageLinksAsTitles("```\n[open](page:p1)")).toBe("```\n[open](page:p1)");
  });

  it("reads phone and date marks as their words, also where page links stay links", () => {
    const text =
      "Call [+1 415 555 0100](phone:+14155550100) by [Friday, 3 pm](event:2026-12-18T15:00), see [Plan](page:p1), [mail](mailto:a@example.test) and `[x](phone:1)`.";
    expect(pageLinksAsTitles(text)).toBe(
      "Call +1 415 555 0100 by Friday, 3 pm, see Plan, [mail](mailto:a@example.test) and `[x](phone:1)`.",
    );
    expect(marksAsWords(text)).toBe(
      "Call +1 415 555 0100 by Friday, 3 pm, see [Plan](page:p1), [mail](mailto:a@example.test) and `[x](phone:1)`.",
    );
    // A space makes it no Markdown link, so its raw syntax would show.
    expect(pageLinksAsTitles("[+1 415](phone:+1 415)")).toBe("+1 415");
  });

  it("drops the event's name with its mark, whatever the name holds", () => {
    for (const name of [
      '"Dentist visit"',
      `"${"Quarterly planning ".repeat(20)}"`,
      '"Lunch (with Ana) at Café 🎉"',
      String.raw`"The \"big\" day :)"`,
      '"The "big" day"',
      "“Dentist visit”",
    ]) {
      expect(marksAsWords(`On [Friday](event:2026-12-18 ${name}).`)).toBe("On Friday.");
    }
  });

  it("writes marks as links that hold their value and an event's name", () => {
    for (const [mark, link] of [
      ["[a\\*b](phone:+44 20 7946 0958)", "[a\\*b](phone:+442079460958)"],
      ["[us](address:12 Harbour Lane, (rear))", "[us](address:12+Harbour+Lane,+%28rear%29)"],
      ["[us](address:5+O'Connell+Street,+Köln)", "[us](address:5+O'Connell+Street,+Köln)"],
      ["[Fri](event:2026-12-18T15:00)", "[Fri](event:2026-12-18T15:00)"],
      [
        '[Fri](event:2026-12-18 "The "big" day (50%)")',
        "[Fri](event:2026-12-18#The%20%22big%22%20day%20%2850%25%29)",
      ],
      [
        String.raw`[Fri](event:2026-12-18 "The \"big\" day")`,
        "[Fri](event:2026-12-18#The%20%22big%22%20day)",
      ],
      ["[Fri](event:2026-12-18 “Lunch”)", "[Fri](event:2026-12-18#Lunch)"],
    ]) {
      expect(marksAsLinks(`On ${mark}, [Plan](page:p1).`)).toBe(`On ${link}, [Plan](page:p1).`);
      expect(marksAsWords(link!)).not.toContain("](");
    }
    const code = "`[x](address:1 High Street)`";
    expect(marksAsLinks(code)).toBe(code);
  });

  it("reads an address as its words and keeps their escapes for Markdown", () => {
    const text = "At [the \\*new\\* shop](address:1+High+Street+(rear),+Leeds).";
    expect(marksAsWords(text)).toBe("At the *new* shop.");
    expect(marksAsWords(text, { markdown: true })).toBe("At the \\*new\\* shop.");
  });

  it("drops marks with brackets or a line break in their words, or a single-quoted name", () => {
    for (const [mark, words] of [
      ['[Friday [tentative]](event:2026-12-18 "Dentist visit")', "Friday [tentative]"],
      ['[Friday,\n3 pm](event:2026-12-18T15:00\n"Dentist\nvisit")', "Friday,\n3 pm"],
      ["[Friday](event:2026-12-18 'Lunch (with Ana)')", "Friday"],
    ])
      expect(marksAsWords(`On ${mark}.`)).toBe(`On ${words}.`);
    // A blank line ends the paragraph, and the link with it.
    for (const text of ["[a\n\nb](event:2026-12-18)", '[a](event:2026-12-18 "b\n\nc")'])
      expect(marksAsWords(text)).toBe(text);
  });

  it("reads service codes and numbers in other digits as their words", () => {
    for (const words of ["*611", "*#06#", "٠٥٠ ١٢٣"])
      expect(marksAsWords(`Ring [${words}](phone:${words}).`)).toBe(`Ring ${words}.`);
  });

  it("leaves code shaped like a mark as written", () => {
    const text = "[kind](event: MouseEvent) { [call](phone:number); }";
    expect(pageLinksAsTitles(text)).toBe(text);
  });

  it("leaves tilde fences as written and keeps a backslash that escapes nothing", () => {
    expect(pageLinksAsTitles("~~~md\n[d](page:p4)\n~~~\nand [e](page:p5)")).toBe(
      "~~~md\n[d](page:p4)\n~~~\nand e",
    );
    expect(pageLinksAsTitles("~~~~\n~~~\n[d](page:p4)")).toBe("~~~~\n~~~\n[d](page:p4)");
    expect(pageLinksAsTitles("a ~~b~~ [c](page:p1)")).toBe("a ~~b~~ c");
    expect(pageLinksAsTitles("[C:\\Users \\[x\\]](page:p1)")).toBe("C:\\Users [x]");
    // A fence line with text after it opens a block but never closes one; trailing spaces may.
    expect(pageLinksAsTitles("```\n```js\n[d](page:p4)\n```  \n[e](page:p5)")).toBe(
      "```\n```js\n[d](page:p4)\n```  \ne",
    );
    expect(pageLinksAsTitles("~~~\n~~~x\n[d](page:p4)")).toBe("~~~\n~~~x\n[d](page:p4)");
    // CRLF line endings close a block like LF, and keep their bytes.
    for (const fence of ["```", "~~~"]) {
      expect(pageLinksAsTitles(`${fence}\r\n[d](page:p4)\r\n${fence} \r\n[e](page:p5)`)).toBe(
        `${fence}\r\n[d](page:p4)\r\n${fence} \r\ne`,
      );
      expect(pageLinksAsTitles(`${fence}\r\n${fence}x\r\n[d](page:p4)`)).toBe(
        `${fence}\r\n${fence}x\r\n[d](page:p4)`,
      );
    }
  });

  it.each(["~~~", "```"])("leaves %s fences inside a multiline quote as written", (fence) => {
    const code = [
      `> ${fence}md`,
      "> [Example](page:p1)",
      ">",
      `> ${fence.slice(1)}`,
      "> [Another example](page:p2)",
      `> ${fence}${fence[0]}  `,
    ].join("\n");
    expect(
      pageLinksAsTitles(`> [Before](page:p3)\n${code}\n> [After](page:p4)\n\n[Outside](page:p5)`),
    ).toBe(`> Before\n${code}\n> After\n\nOutside`);
  });

  it("resumes replacing links after a quoted fence with carriage-return line endings", () => {
    const code = "> ~~~md\r> [Example](page:p1)\r> ~~~";
    expect(pageLinksAsTitles(`${code}\r> [After](page:p2)`)).toBe(`${code}\r> After`);
  });

  it("ends an unclosed fence at the end of its own quote", () => {
    const nested = "> > ~~~\r\n> > [Example](page:p1)";
    const separate = "> ~~~\r\n> [Another example](page:p4)";
    expect(
      pageLinksAsTitles(
        `${nested}\r\n> [Parent](page:p2)\r\n\r\n[Outside](page:p3)\r\n\r\n${separate}`,
      ),
    ).toBe(`${nested}\r\n> Parent\r\n\r\nOutside\r\n\r\n${separate}`);
  });

  it("stays linear on 100 KB of brackets that never close", () => {
    for (const input of [
      "[".repeat(100_000),
      `[${"\\[".repeat(50_000)}`,
      `[${"\\]".repeat(50_000)}`,
      `[a](page:${"a".repeat(100_000)}`,
      '[a](event:1 "'.repeat(10_000),
      String.raw`[a](event:1"\"`.repeat(10_000),
      "[a](event:1 '".repeat(10_000),
      `[a](event:1${" '".repeat(50_000)}(`,
      "[a](address:1(".repeat(10_000),
      `[a](event:1 "${'" '.repeat(50_000)})`,
      `${"[".repeat(30_000)}\n\n${"](event:1)".repeat(30_000)}`,
      "[a]".repeat(33_000),
      "` ".repeat(50_000),
      Array.from({ length: 400 }, (_, n) => `${"`".repeat(n + 1)}x`).join(""),
      `${"```\n".repeat(20_000)}`,
      `${"~~~\n".repeat(20_000)}`,
      "> > ~~~\n> > [example](page:p1)\n> [link](page:p2)\n\n".repeat(5_000),
      // Long fences with text after them, which close nothing, over many short closers.
      `${"````x\n".repeat(20_000)}${"```\n".repeat(20_000)}`,
      // Fences getting shorter, then many short ones: each long fence looks past them all.
      `${Array.from({ length: 1_000 }, (_, n) => `${"`".repeat(1_003 - n)}\n`).join("")}${"```\n".repeat(50_000)}`,
    ]) {
      expectLinearTime(() => pageLinksAsTitles(input));
    }
  });
});

describe("uniquePages", () => {
  it("lists a page once, where it first appeared, when the list shifted between two reads", () => {
    const page = (id: string, read: number) => ({ id, read });
    expect(uniquePages([page("a", 1), page("b", 1), page("b", 2), page("c", 2)])).toEqual([
      page("a", 1),
      page("b", 1),
      page("c", 2),
    ]);
  });
});

describe("pageCardSuperseded", () => {
  const card = (id: string, pageId: string, version: number) => ({
    id,
    blocks: [{ kind: "page" as const, pageId, version, title: "Plan" }],
  });

  it("marks a card older only when a later card in the thread shows the same page", () => {
    const thread = [card("m1", "p1", 1), card("m2", "p2", 1), card("m3", "p1", 2)];
    const newest = newestPageCards(thread);
    expect(pageCardSuperseded(newest, "m1", { pageId: "p1", version: 1 })).toBe(true);
    expect(pageCardSuperseded(newest, "m3", { pageId: "p1", version: 2 })).toBe(false);
    expect(pageCardSuperseded(newest, "m2", { pageId: "p2", version: 1 })).toBe(false);
    // A routine's refresh or another chat's edit saves a newer version with no card here.
    const alone = newestPageCards([card("m1", "p1", 1)]);
    expect(pageCardSuperseded(alone, "m1", { pageId: "p1", version: 1 })).toBe(false);
    // A card folded under the reply after it is that reply's card.
    const folded = newestPageCards(thread, (id) => (id === "m3" ? "m4" : id));
    expect(pageCardSuperseded(folded, "m4", { pageId: "p1", version: 2 })).toBe(false);
  });
});

describe("page replies", () => {
  const page = (pageId: string, version: number): MessageBlock => ({
    kind: "page",
    pageId,
    version,
    title: `Page ${pageId}`,
  });
  const text = (value: string): MessageBlock => ({ kind: "text", text: value });
  const messages = [
    { id: "m1", blocks: [page("p1", 1)] },
    { id: "m2", blocks: [page("p2", 1)] },
    { id: "m3", blocks: [text("hi"), page("p1", 2)] },
    { id: "progress:run-1", blocks: [page("p1", 3)] },
    { id: "m4", blocks: [text("later")] },
  ];

  it("picks the newest saved message holding the page, never a live one or another page", () => {
    expect(pageReplyTargetId(messages, "p1")).toBe("m3");
    expect(pageReplyTargetId(messages, "p2")).toBe("m2");
    expect(pageReplyTargetId(messages, "p9")).toBeNull();
  });

  it("replies to the page's card, else links the page, and keeps a reply the user picked", () => {
    expect(pageReply("B", messages, { id: "p2", title: "Older" })).toEqual({
      text: "B",
      replyToMessageId: "m2",
    });
    expect(pageReply("B", messages, { id: "p9", title: "Q3 [draft]" })).toEqual({
      text: "> [Q3 \\[draft\\]](page:p9)\n\nB",
    });
    expect(pageReply("B", messages, { id: "p1", title: "Plan" }, "m4")).toEqual({ text: "B" });
    expect(pageReply("B", messages, null)).toEqual({ text: "B" });
  });
});
