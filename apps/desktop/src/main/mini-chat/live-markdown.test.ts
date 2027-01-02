import { expect, it } from "vitest";
import { settleMarkdown } from "./live-markdown.js";

it("never shows a mark before the text it formats while a reply is being written", () => {
  const reply = [
    "Growth is **mostly new** and `pnpm **x**` _runs_ ~~daily~~, see [the plan](https://a.example).",
    "- One *item*\n- [ ] Two",
    "| Name | Users |\n|---|--:|\n| Free | **12** |\n| Team | 3 |",
    "```sh\nls **\n```",
    "2*3 is 6\n\n---\n\n1. Done",
  ].join("\n\n");
  for (let end = 1; end <= reply.length; end++) {
    const shown = settleMarkdown(reply.slice(0, end).trim());
    const prose = shown.replace(/```[^`]*(?:```|$)/g, "");
    const words = prose.replace(/`[^`]*`/g, "");
    expect(words, shown).not.toContain("`");
    expect(words.split("**").length % 2, shown).toBe(1);
    // A dash alone under a line makes it a heading. A table header alone shows its pipes.
    expect(shown).not.toMatch(/[^\n]\n[-=]+$|\| Users \|$/);
  }
  expect(settleMarkdown(reply)).toBe(reply);
});

it.each([
  ["See [the pl", "See the pl"],
  ["See [the plan](https://a.exa", "See the plan"],
  ["**Total: `12", "**Total: `12`**"],
  ["2*3", "2*3"],
  ["Result\n\n4", "Result\n"],
  ["```sh\nls\n``", "```sh\nls"],
  ["| A |\n|---|\n| 1 |\n|", "| A |\n|---|\n| 1 |"],
])("settles %j as %j", (written, shown) => {
  expect(settleMarkdown(written)).toBe(shown);
});
