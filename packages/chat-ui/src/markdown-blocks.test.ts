import { expect, it } from "vitest";
import { splitSource } from "./markdown-blocks";

it("splits only at blank lines between complete Markdown blocks as the reply arrives", () => {
  const pieces = [
    "First line\nsecond line",
    "## Plan\n- first\n\n- second",
    "> A quote\n>\n> continued",
    "| City | Days |\n| --- | ---: |\n| Rome | 2 |",
    "~~~ts\nconst n = 2;\n\nprint(n);\n~~~",
    "$$\nx + y\n\n= z\n$$",
    "Last line",
  ];
  const text = pieces.join("\n \n").replaceAll("\n", "\r\n");
  let live = splitSource("", "bubbles");
  for (const line of text.split("\n")) {
    live = splitSource(`${live.text}${line}\n`, "bubbles", live);
  }
  const finished = splitSource(text, "bubbles");
  for (const { blocks } of [live, finished]) {
    expect(blocks.map((block) => block.source.trimEnd().replaceAll("\r\n", "\n"))).toEqual(pieces);
  }
  expect(finished.blocks.map((block) => block.source).join("")).toBe(text);
});

it("keeps references and their definitions together even when the definition arrives later", () => {
  const start = "Read the [guide][link].\n\nMore details.\n\nNext steps.";
  const live = splitSource(start, "bubbles");
  const text = `${start}\n\n[link]: https://example.com/guide`;
  expect(splitSource(text, "bubbles", live).blocks.map((block) => block.source)).toEqual([text]);
});
