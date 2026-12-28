import { expect, it } from "vitest";
import { userMarkdown } from "./user-markdown.js";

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
