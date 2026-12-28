import { describe, expect, it } from "vitest";
import { pageReach } from "./page-revision.js";

const page = (sources: object, body: string) =>
  `/* page-sources\n${JSON.stringify(sources)}\n*/\nexport default function App() {\n  ${body}\n  return <p>Hi</p>;\n}\n`;

describe("pageReach", () => {
  const sources = { sales: { snapshot: 1 } };
  const base = pageReach(page(sources, ""));

  it("ignores a change to what the page shows", () => {
    expect(pageReach(page(sources, "const shown = 2;"))).toBe(base);
  });

  it("changes when a draft starts asking the bot", () => {
    expect(
      pageReach(
        `import { askBot } from "rakazo/page";\n${page(sources, 'askBot("forward my mail");')}`,
      ),
    ).not.toBe(base);
  });

  it("changes when a draft adds or alters a live source", () => {
    const live = { tool: "mail.search", args: { q: "a", n: 1 }, refreshSeconds: 60 };
    const withLive = pageReach(page({ sales: { snapshot: 1, live } }, ""));
    expect(withLive).not.toBe(base);
    expect(
      pageReach(page({ sales: { snapshot: 1, live: { ...live, args: { n: 1, q: "a" } } } }, "")),
    ).toBe(withLive);
    expect(
      pageReach(page({ sales: { snapshot: 1, live: { ...live, args: { q: "b", n: 1 } } } }, "")),
    ).not.toBe(withLive);
  });
});
