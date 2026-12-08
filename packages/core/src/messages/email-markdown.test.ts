import { describe, expect, it } from "vitest";
import { emailHtmlFromMarkdown as render } from "./email-markdown.js";

const emailHtmlFromMarkdown = (markdown: string) =>
  render(markdown, { redact: (value) => value, maxChars: 100_000 })?.html ?? "";

describe("emailHtmlFromMarkdown", () => {
  it("draws tables with inline styles and keeps line breaks", () => {
    const html = emailHtmlFromMarkdown(
      "| Item | Qty |\n| -- | --: |\n| Tea | 2 |\n\nThanks,\nScout",
    );

    expect(html).toContain('<table style="border-collapse: collapse; margin: 12px 0">');
    expect(html).toMatch(/<th align="left" style="border: [^"]+">Item<\/th>/);
    expect(html).toMatch(/<td align="right" style="border: [^"]+">2<\/td>/);
    expect(html).toContain("<p>Thanks,<br>\nScout</p>");
  });

  it("leaves out raw HTML, remote images and links other than web and mail addresses", () => {
    const html = emailHtmlFromMarkdown(
      [
        '<a href="https://evil.test">raw</a><script>alert(1)</script>',
        "![pixel](https://tracker.test/p.gif) ![](https://tracker.test/q.gif)",
        "[run](javascript:alert(1)) [site](https://shop.test/a) [mail](mailto:a@shop.test)",
      ].join("\n\n"),
    );

    expect(html).not.toMatch(/<script|<img|evil\.test|tracker\.test|javascript:/);
    expect(html).toContain("pixel");
    expect(html).toContain("run");
    expect(html).toContain('<a href="https://shop.test/a">site</a>');
    expect(html).toContain('<a href="mailto:a@shop.test">mail</a>');
  });
});
