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
