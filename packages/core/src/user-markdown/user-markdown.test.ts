import { describe, expect, it } from "vitest";
import { chatParser, plainTextLinkParts, userMarkdown, wrapBareLinks } from "./user-markdown.js";

it("keeps ordinary punctuation, incomplete markup and unsupported links literal", () => {
  for (const text of [
    "2 * 3 * 4",
    "foo_bar_baz",
    "**unfinished",
    "1.23",
    "[label](javascript:void(0))",
    "![photo](https://example.test/image)",
  ])
    expect(userMarkdown(text)).toBeUndefined();
});

it("keeps mentions and links inert inside code, including fenced examples", () => {
  const parts = userMarkdown("**Hi** `@team`\n\n```md\n**example** https://example.test\n```");
  expect(parts?.filter((part) => part.code)).toEqual([
    { type: "text", code: true, value: "@team" },
    { type: "text", code: true, value: "**example** https://example.test" },
  ]);
});

it("keeps explicit links, email and page chips in formatted prose without linking bare domains", () => {
  const parts = userMarkdown(
    "**Read** <https://example.test/docs> <mail@example.test> [Plan](page:p1) (https://example.test/a_(b)) team@example.test www.example.test",
  );
  expect(parts?.filter((part) => part.type !== "text")).toEqual([
    { type: "link", value: "https://example.test/docs", href: "https://example.test/docs" },
    { type: "link", value: "mail@example.test", href: "mailto:mail@example.test" },
    { type: "page", value: "Plan", pageId: "p1" },
    { type: "link", value: "https://example.test/a_(b)", href: "https://example.test/a_(b)" },
    { type: "link", value: "team@example.test", href: "mailto:team@example.test" },
  ]);
});

describe("bare links in CJK text", () => {
  const cases: [string, string[]][] = [
    ["已合并（https://example.test/pull/1）。之后再看", ["https://example.test/pull/1"]],
    [
      "见 https://example.test/a，和「https://example.test/b」、https://example.test。",
      ["https://example.test/a", "https://example.test/b", "https://example.test"],
    ],
    [
      "https://example.test/wiki/中文 https://example.test/東京",
      ["https://example.test/wiki/中文", "https://example.test/東京"],
    ],
    ["https://example.test/a_(b)）", ["https://example.test/a_(b)"]],
  ];

  it.each(cases)("ends each link at the punctuation in %s", (text, links) => {
    const parsed: string[] = [];
    const paragraph = chatParser.parse(text).children[0];
    if (paragraph?.type === "paragraph") {
      for (const node of paragraph.children) if (node.type === "link") parsed.push(node.url);
    }
    expect(parsed).toEqual(links);
    expect(
      plainTextLinkParts(text).flatMap((part) => (part.type === "link" ? [part.value] : [])),
    ).toEqual(links);
  });

  it("ends a www link that follows such punctuation there too", () => {
    expect(
      chatParser.parse("官网（www.example.test）。**登录**：www.example.test/a，再看").children[0],
    ).toMatchObject({
      children: [
        { type: "text", value: "官网（" },
        { type: "link", url: "http://www.example.test" },
        { type: "text", value: "）。" },
        { type: "strong" },
        { type: "text", value: "：" },
        { type: "link", url: "http://www.example.test/a" },
        { type: "text", value: "，再看" },
      ],
    });
  });

  it("still formats the text after a link", () => {
    expect(chatParser.parse("（https://example.test/a）。**重点**").children[0]).toMatchObject({
      children: [
        { type: "text", value: "（" },
        { type: "link", url: "https://example.test/a" },
        { type: "text", value: "）。" },
        { type: "strong" },
      ],
    });
  });

  it("marks where a link ends when only ASCII punctuation separates it from the text", () => {
    expect(
      wrapBareLinks(
        "(https://example.test/a)。**重点：https://example.test/b**。\n\n| 甲 |\n|---|\n| https://example.test/c。 |",
      ),
    ).toBe(
      "(<https://example.test/a>)。**重点：<https://example.test/b>**。\n\n| 甲 |\n|---|\n| <https://example.test/c>。 |",
    );
  });
});
