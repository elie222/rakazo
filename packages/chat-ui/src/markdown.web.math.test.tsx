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
    { kind: "text", text: `${equations} Ask [x](rakazo-mention:bot-x).` },
  ]);
});

it("leaves a display math fence on its own line when adding a mention", () => {
  const equation = "$$\nx^2\n$$";
  const bot = { id: "bot-x", name: "x" };
  expect(withBlockMentions([{ kind: "text", text: equation }], [bot])).toEqual([
    { kind: "text", text: `[x](rakazo-mention:bot-x#added)\n\n${equation}` },
  ]);
});

it("preserves a leading bracket display equation after adding a mention", async () => {
  const equation = "\\[\nx^2\n\\]";
  const bot = { id: "bot-x", name: "x" };
  const [block] = withBlockMentions([{ kind: "text", text: equation }], [bot]);
  expect(block).toEqual({
    kind: "text",
    text: `[x](rakazo-mention:bot-x#added)\n\n${equation}`,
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
      String.raw`See \[1\] and [\[2\]](https://example.test) and [\[x^2\]](https://example.test).

\[1\] Footnote text.

- \[ \]`,
    );
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs[0]?.textContent).toBe("See [1] and [2] and [x^2].");
    expect(paragraphs[1]?.textContent).toBe("[1] Footnote text.");
    expect(container.querySelectorAll("math")).toHaveLength(0);
    expect(container.querySelector("a")?.textContent).toBe("[2]");
    expect(container.querySelector("li")?.textContent).toBe("[ ]");
  });
});

it.each([
  [String.raw`\[x^2\].`, "."],
  ["\\[\nx^2\n\\].", "."],
  [String.raw`Result: \[\frac{a}{b} = c\]`, "Result:"],
  [String.raw`The identity \[x^2 + y^2 = z^2\] holds.`, "holds."],
  [String.raw`Result: \[E = mc^2\]。`, "。"],
])(
  "typesets bracket display math inline or with trailing punctuation: %s",
  async (source, surrounding) => {
    await withMarkdown(async ({ container, render }) => {
      await render(source);
      await vi.waitFor(() => expect(container.querySelector("math[display=block]")).not.toBeNull());
      expect(container.textContent).toContain(surrounding);
    });
  },
);

it("keeps multiline and streaming bracket math from turning into Setext headings", async () => {
  await withMarkdown(async ({ container, render }) => {
    const partial = "Previous paragraph.\n\n\\[\na + b\n=\nc";
    await render(partial, true);
    expect(container.querySelector("math")).toBeNull();
    expect(container.querySelector("h1")).toBeNull();
    expect(container.textContent).toContain("\\[\na + b\n=\nc");

    await render(`${partial}\n\\]`, true);
    await vi.waitFor(() => expect(container.querySelector("math[display=block]")).not.toBeNull());
    expect(container.querySelector("h1")).toBeNull();
  });
});

it("closes a multiline bracket equation when \\] ends the final content line", async () => {
  await withMarkdown(async ({ container, render }) => {
    await render("\\[\nx^2\\]\n\n**Next paragraph**");
    await vi.waitFor(() => expect(container.querySelector("math[display=block]")).not.toBeNull());
    expect(container.querySelector("strong")?.textContent).toBe("Next paragraph");
  });
});

it("strips blockquote markers from multiline bracket equations for rendering and copy", async () => {
  await withMarkdown(async ({ container, render }) => {
    await render("> \\[\n> x^2\n> \\]");
    await vi.waitFor(() =>
      expect(container.querySelector("blockquote math[display=block]")).not.toBeNull(),
    );
    const mathEl = container.querySelector("blockquote math[display=block]");
    const wrapper = container.querySelector("blockquote [data-math-source]");
    expect(mathEl?.textContent).not.toContain(">");
    expect(wrapper?.getAttribute("data-math-source")).toBe("\\[\nx^2\n\\]");
  });
});

it("normalizes common LaTeX display environments for KaTeX", async () => {
  await withMarkdown(async ({ container, render }) => {
    await render(
      "$$\n\\begin{equation}x^2 + y^2 = z^2\\label{eq:pythag}\\nonumber\\end{equation}\n$$\n\n$$\n\\begin{eqnarray}a &=& b\\end{eqnarray}\n$$",
    );
    await vi.waitFor(() =>
      expect(container.querySelectorAll("math[display=block]")).toHaveLength(2),
    );
  });
});

it("restores original TeX delimiters when copying a selection containing math", async () => {
  await withMarkdown(async ({ container, render }) => {
    document.body.append(container);
    try {
      await render("Use $x_i^2$ here.\n\n\\[\\frac{1}{2}\\]");
      await vi.waitFor(() => expect(container.querySelectorAll("math")).toHaveLength(2));

      const markdownRoot = container.querySelector(".rk-chat-markdown");
      const firstMath = container.querySelector("[data-math-source]");
      const paragraphs = container.querySelectorAll("p");
      expect(markdownRoot).not.toBeNull();
      expect(firstMath).not.toBeNull();

      // Selecting across both an inline and display formula restores original TeX delimiters.
      const range = document.createRange();
      range.setStart(paragraphs[0]!.firstChild!, 0);
      range.setEndAfter(paragraphs[1]!);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      const setData = vi.fn();
      const copyEvent = new Event("copy", { bubbles: true, cancelable: true });
      Object.defineProperty(copyEvent, "clipboardData", { value: { setData } });
      markdownRoot!.dispatchEvent(copyEvent);

      expect(copyEvent.defaultPrevented).toBe(true);
      expect(setData).toHaveBeenCalledWith("text/plain", "Use $x_i^2$ here.\n\n\\[\\frac{1}{2}\\]");

      // Selecting plain text without math leaves native browser copy untouched.
      const plainRange = document.createRange();
      plainRange.setStart(paragraphs[0]!.firstChild!, 0);
      plainRange.setEnd(paragraphs[0]!.firstChild!, 3);
      selection.removeAllRanges();
      selection.addRange(plainRange);

      const plainSetData = vi.fn();
      const plainCopy = new Event("copy", { bubbles: true, cancelable: true });
      Object.defineProperty(plainCopy, "clipboardData", { value: { setData: plainSetData } });
      markdownRoot!.dispatchEvent(plainCopy);

      expect(plainCopy.defaultPrevented).toBe(false);
      expect(plainSetData).not.toHaveBeenCalled();

      // Copying math alongside a fenced code block preserves trailing spaces and blank lines in code.
      await render("Use $x^2$ with:\n\n```py\ns = '''a  \n\n\nb'''\n```");
      await vi.waitFor(() => expect(container.querySelector("math")).not.toBeNull());
      const mixedRange = document.createRange();
      mixedRange.selectNodeContents(markdownRoot!);
      selection.removeAllRanges();
      selection.addRange(mixedRange);

      const mixedSetData = vi.fn();
      const mixedCopy = new Event("copy", { bubbles: true, cancelable: true });
      Object.defineProperty(mixedCopy, "clipboardData", { value: { setData: mixedSetData } });
      markdownRoot!.dispatchEvent(mixedCopy);

      expect(mixedCopy.defaultPrevented).toBe(true);
      expect(mixedSetData).toHaveBeenCalledWith(
        "text/plain",
        "Use $x^2$ with:\n\ns = '''a  \n\n\nb'''",
      );
    } finally {
      window.getSelection()?.removeAllRanges();
      container.remove();
    }
  });
});
