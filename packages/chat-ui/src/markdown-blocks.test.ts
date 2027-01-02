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

it("keeps the first live bubble mounted when code contains a computed property", () => {
  const first = splitSource("First.", "bubbles");
  const start = "First.\n\nSecond.\n\n~~~js\nconst obj = { [id]";
  const partial = splitSource(start, "bubbles", first);
  const text = `${start}: 42 };\n~~~`;
  const complete = splitSource(text, "bubbles", partial);
  expect(complete.blocks.map((block) => block.source)).toEqual([
    "First.\n\n",
    "Second.\n\n",
    "~~~js\nconst obj = { [id]: 42 };\n~~~",
  ]);
  expect(complete.blocks[0]?.key).toBe(first.blocks[0]?.key);
});

it.each(["[^note]: more detail", "> [guide]: https://example.com/guide"])(
  "resolves document-wide references for %s",
  (definition) => {
    const text = `Read [guide] or the note[^note].\n\nAnother paragraph.\n\n${definition}`;
    expect(splitSource(text, "bubbles").blocks.map((block) => block.source)).toEqual([text]);
  },
);

it("attaches hidden HTML to nearby text without losing source offsets", () => {
  const text = "<!-- start -->\n\nOne\n\n<!-- middle -->\n\n<span></span>\n\nTwo\n\n<!-- end -->";
  const { blocks } = splitSource(text, "bubbles");
  expect(blocks.map(({ start }) => start)).toEqual([0, text.indexOf("Two")]);
  expect(blocks.map(({ source }) => source).join("")).toBe(text);
});

it("keeps multiline bracket math in one bubble even while waiting for its closing line", () => {
  const start = "Intro\n\n\\[\nx+y\n\n=z";
  const live = splitSource(start, "bubbles");
  expect(live.blocks).toHaveLength(2);
  const finished = splitSource(`${start}\n\\]\n\nEnd`, "bubbles", live);
  expect(finished.blocks.map(({ source }) => source.trimEnd())).toEqual([
    "Intro",
    "\\[\nx+y\n\n=z\n\\]",
    "End",
  ]);
});
