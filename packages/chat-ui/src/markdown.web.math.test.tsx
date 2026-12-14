// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatMarkdown, withBlockMentions } from "./markdown.web";

async function withMarkdown(
  run: (options: {
    container: HTMLElement;
    render: (text: string, streaming?: boolean) => Promise<void>;
  }) => Promise<void>,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await run({
      container,
      render: (text, streaming) =>
        act(async () => {
          root.render(<ChatMarkdown streaming={streaming}>{text}</ChatMarkdown>);
        }),
    });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
}

it.each([
  ["Use $x_i^2$ here.", "inline"],
  [String.raw`Use \(x_i^2\) here.`, "inline"],
  [String.raw`$$\frac{1}{2}$$`, "block"],
  ["$$\n\\frac{1}{2}\n$$", "block"],
  [String.raw`\[\frac{1}{2}\]`, "block"],
  ["\\[\nx^2\n\\]  ", "block"],
  [String.raw`\[a\ \]`, "block"],
  ["See this:\n  \\[x^2\\]", "block"],
])("typesets %s as %s math", async (source, display) => {
  await withMarkdown(async ({ container, render }) => {
    await render(source);
    await vi.waitFor(() => {
      expect(container.querySelector("math")?.getAttribute("display") ?? "inline").toBe(display);
      expect(container.querySelector("math")).not.toBeNull();
    });
  });
});

it("preserves ordinary currency between formulas", async () => {
  await withMarkdown(async ({ container, render }) => {
    await render("Prices are $5 and $10. Use $x^2$ here.");
    await vi.waitFor(() => expect(container.querySelectorAll("math")).toHaveLength(1));
    expect(container.textContent).toContain("Prices are $5 and $10.");
  });
});

it.each(["5$, 10$", "$HOME/$USER"])("keeps %s literal next to a formula", async (literal) => {
  await withMarkdown(async ({ container, render }) => {
    await render(`${literal}. Use $x^2$ here.`);
    await vi.waitFor(() => expect(container.querySelector("math")).not.toBeNull());
    expect(container.querySelectorAll("math")).toHaveLength(1);
    expect(container.textContent).toContain(literal);
  });
});

it.each(["Pizza ($$) or Sushi ($$)", "Both are rated $$ or $$"])(
  "keeps price tiers literal next to a display equation: %s",
  async (prices) => {
    await withMarkdown(async ({ container, render }) => {
      await render(`${prices}. Then $$x^2$$.`);
      await vi.waitFor(() => expect(container.querySelector("math")).not.toBeNull());
      expect(container.querySelectorAll("math")).toHaveLength(1);
      expect(container.querySelector("math")?.querySelector("annotation")?.textContent).toBe("x^2");
      expect(container.textContent).toContain(prices);
    });
  },
);

it("keeps an oversized equation readable without typesetting it", async () => {
  await withMarkdown(async ({ container, render }) => {
    const tex = "x+".repeat(4096);
    const large = `$$${tex}x$$`;
    await render(`$x^2$\n\n${large}`);
    await vi.waitFor(() => expect(container.querySelector("math")).not.toBeNull());
    expect(container.querySelectorAll("math")).toHaveLength(1);
    expect(container.textContent).toContain(large);
  });
});

it("keeps a display equation as source until the closing delimiter arrives", async () => {
  await withMarkdown(async ({ container, render }) => {
    const partial = "Previous paragraph.\n\n$$\n\\frac{1}{2}\n";
    await render(partial, true);
    expect(container.querySelector("math")).toBeNull();
    expect(container.textContent).toContain("$$\n\\frac{1}{2}");
    await render(`${partial}$$`, true);
    await vi.waitFor(() => expect(container.querySelector("math[display=block]")).not.toBeNull());
  });
});

it("leaves delimiters in code spans and fenced code alone", async () => {
  await withMarkdown(async ({ container, render }) => {
    await render("`$x$`\n\n```\n$$\nx^2\n$$\n```");
    expect(container.querySelector("math")).toBeNull();
    expect(container.querySelector("p code")?.textContent).toBe("$x$");
    expect(container.querySelector("pre code")?.textContent).toContain("$$\nx^2\n$$");
  });
});

it("shows the source of unsupported TeX alongside valid equations", async () => {
  await withMarkdown(async ({ container, render }) => {
    await render(String.raw`Try $\unknowncommand{a}$ instead of $x^2$.`);
    await vi.waitFor(() => expect(container.querySelectorAll("math")).toHaveLength(1));
    expect(container.textContent).toContain(String.raw`$\unknowncommand{a}$`);
  });
});

it("keeps math source intact and links a bot name in prose", () => {
  const equations = String.raw`Use $x$ or \(x\), then compare $$x^2$$.`;
  const bot = { id: "bot-x", name: "x" };
  expect(withBlockMentions([{ kind: "text", text: `${equations} Ask x.` }], [bot])).toEqual([
    { kind: "text", text: `${equations} Ask [x](autobots-mention:bot-x).` },
  ]);
});

it("leaves a display math fence on its own line when adding a mention", () => {
  const equation = "$$\nx^2\n$$";
  const bot = { id: "bot-x", name: "x" };
  expect(withBlockMentions([{ kind: "text", text: equation }], [bot])).toEqual([
    { kind: "text", text: `[x](autobots-mention:bot-x#added)\n\n${equation}` },
  ]);
});

it("preserves a leading bracket display equation after adding a mention", async () => {
  const equation = "\\[\nx^2\n\\]";
  const bot = { id: "bot-x", name: "x" };
  const [block] = withBlockMentions([{ kind: "text", text: equation }], [bot]);
  expect(block).toEqual({
    kind: "text",
    text: `[x](autobots-mention:bot-x#added)\n\n${equation}`,
  });
  await withMarkdown(async ({ container, render }) => {
    if (block?.kind !== "text") throw new Error("Expected a text block");
    await render(block.text);
    await vi.waitFor(() => expect(container.querySelector("math[display=block]")).not.toBeNull());
  });
});

it.each([
  ["> $$\n> x^2", "$$\nx^2"],
  ["> $$\n> \\unknowncommand{a}\n> $$", "$$\n\\unknowncommand{a}\n$$"],
])("shows quoted equation source without quote prefixes", async (text, source) => {
  await withMarkdown(async ({ container, render }) => {
    await render(text);
    expect(container.querySelector("blockquote")?.textContent).toContain(source);
  });
});

it("keeps escaped brackets in prose, links, and an empty list item", async () => {
  await withMarkdown(async ({ container, render }) => {
    await render(
      String.raw`See \[1\] and [\[2\]](https://example.test).

- \[ \]`,
    );
    expect(container.querySelector("p")?.textContent).toBe("See [1] and [2].");
    expect(container.querySelector("a")?.textContent).toBe("[2]");
    expect(container.querySelector("li")?.textContent).toBe("[ ]");
  });
});
