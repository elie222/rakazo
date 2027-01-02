// @vitest-environment ctrl-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import remarkBreaks from "remark-breaks";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it, vi } from "vitest";
import { chatGfm } from "./markdown";
import { ChatMarkdown } from "./markdown.web";
import { createRenderedMarkdownCache, splitMarkdownBlocks } from "./markdown-blocks.web";

const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return {
    ...actual,
    default: (options: Parameters<typeof actual.default>[0]) => {
      parses.count += 1;
      return actual.default(options);
    },
  };
});

it("draws finished text again without parsing it again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  parses.count = 0;
  const container = document.createElement("div");
  const root = createRoot(container);
  const text = "A **reused** message with a [link](https://example.test).";

  await act(async () => root.render(<ChatMarkdown>{text}</ChatMarkdown>));
  const firstHtml = container.innerHTML;
  await act(async () => root.render(null));
  await act(async () => root.render(<ChatMarkdown>{text}</ChatMarkdown>));
  expect(parses.count).toBe(1);
  expect(container.innerHTML).toBe(firstHtml);

  await act(async () => root.render(<ChatMarkdown streaming>{`${text} More`}</ChatMarkdown>));
  await act(async () => root.render(<ChatMarkdown streaming>{`${text} More text`}</ChatMarkdown>));
  expect(parses.count).toBeGreaterThan(1);
  await act(async () => root.unmount());
});

it("splits streaming blocks incrementally without re-parsing completed earlier blocks", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  parses.count = 0;
  const container = document.createElement("div");
  const root = createRoot(container);

  const p1 = "First completed paragraph.";
  const p2 = "Second completed paragraph.";
  const p3 = "Third streaming";
  await act(async () =>
    root.render(<ChatMarkdown streaming>{`${p1}\n\n${p2}\n\n${p3}`}</ChatMarkdown>),
  );
  const afterInitial = parses.count;
  expect(afterInitial).toBe(3);

  // Appending to the streaming tail re-parses only the active tail block, not earlier completed blocks.
  await act(async () =>
    root.render(<ChatMarkdown streaming>{`${p1}\n\n${p2}\n\n${p3} more tokens`}</ChatMarkdown>),
  );
  expect(parses.count).toBe(afterInitial + 1);

  // Finishing streaming parses only the final block once; completed blocks stay cached.
  await act(async () =>
    root.render(<ChatMarkdown>{`${p1}\n\n${p2}\n\n${p3} more tokens`}</ChatMarkdown>),
  );
  expect(parses.count).toBe(afterInitial + 2);
  await act(async () => root.unmount());
});

describe("splitMarkdownBlocks", () => {
  const parser = unified().use(remarkParse).use([chatGfm, remarkBreaks]);

  it("reuses earlier block objects across appended streaming frames", () => {
    const first = splitMarkdownBlocks(
      "Para one.\n\n```ts\nconst x = 1;\n```\n\nPara three",
      undefined,
      parser,
    );
    expect(first.blocks.map((block) => block.type)).toEqual(["paragraph", "code", "paragraph"]);

    const second = splitMarkdownBlocks(
      "Para one.\n\n```ts\nconst x = 1;\n```\n\nPara three extended",
      first,
      parser,
    );
    // Block 0 (before the last 2 blocks) is preserved by reference without re-parsing.
    expect(second.blocks[0]).toBe(first.blocks[0]);
    expect(second.blocks.map((block) => block.key)).toEqual([
      "paragraph-0",
      "code-0",
      "paragraph-1",
    ]);
  });

  it("disables block splitting when a document link definition is present", () => {
    const split = splitMarkdownBlocks(
      "See [docs][ref].\n\n[ref]: https://example.test/docs",
      undefined,
      parser,
    );
    expect(split.blocks).toHaveLength(1);
    expect(split.blocks[0]?.type).toBe("root");
  });
});

describe("createRenderedMarkdownCache", () => {
  it("evicts least-recently-used entries when exceeding the character budget and promotes hits", () => {
    const cache = createRenderedMarkdownCache({ charLimit: 10, entryCharLimit: 8 });
    const render = vi.fn((source: string) => createElement("p", null, source));

    const a1 = cache.getOrRender("aaaa", render);
    const b1 = cache.getOrRender("bbbb", render);
    expect(render).toHaveBeenCalledTimes(2);
    expect(cache.charCount()).toBe(8);

    // Promote "aaaa" to MRU so "bbbb" becomes the oldest entry.
    expect(cache.getOrRender("aaaa", render)).toBe(a1);
    expect(render).toHaveBeenCalledTimes(2);

    // Adding "cccc" (4 chars -> 12 > 10) evicts "bbbb", keeping "aaaa" and "cccc".
    cache.getOrRender("cccc", render);
    expect(cache.charCount()).toBe(8);
    expect(cache.getOrRender("aaaa", render)).toBe(a1);
    expect(render).toHaveBeenCalledTimes(3);

    // "bbbb" was evicted, so requesting it renders again (and evicts "cccc").
    const b2 = cache.getOrRender("bbbb", render);
    expect(b2).not.toBe(b1);
    expect(render).toHaveBeenCalledTimes(4);

    // Entries over entryCharLimit bypass the cache without evicting existing entries.
    cache.getOrRender("123456789", render);
    expect(render).toHaveBeenCalledTimes(5);
    expect(cache.size()).toBe(2);
  });
});
