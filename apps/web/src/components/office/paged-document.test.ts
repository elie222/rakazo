// @vitest-environment jsdom

import { expect, it, vi } from "vitest";
import { presentationDocument, wordDocument } from "./paged-document";

const labels = {
  thumbnails: "Thumbnails",
  resize: "Resize thumbnails",
  thumbnail: (number: number) => `Slide ${number}`,
};

vi.mock("@jvmr/pptx-to-html", () => ({
  pptxToHtml: async () => ["<p>First slide</p>", "<p>Second slide</p>"],
}));

vi.mock("docx-preview", () => ({
  renderAsync: async (_bytes: Uint8Array, body: HTMLElement, styles: HTMLElement) => {
    styles.innerHTML = "<style>.docx { color: black }</style>";
    body.innerHTML = `<div class="docx-wrapper"><section class="docx">One <a href="javascript:alert(1)">run</a> <a href="https://example.com">site</a></section><section class="docx">Two</section></div>`;
  },
}));

it("numbers each slide and tracks which one is in view", async () => {
  const deck = await presentationDocument(new Uint8Array([1]), labels);

  expect(deck.pageCount).toBe(2);
  expect(deck.html).toContain(
    '<section data-rakazo-page="0"><div><p>First slide</p></div></section>',
  );
  expect(deck.html).toContain(
    '<section data-rakazo-page="1"><div><p>Second slide</p></div></section>',
  );
  expect(deck.html).toContain("rakazo-page:position");
  expect(deck.html).toContain("rakazo-page:go-to");
});

it("numbers each Word page and leaves nothing behind in the app's own document", async () => {
  const document_ = await wordDocument(new Uint8Array([1]), labels);

  expect(document_.pageCount).toBe(2);
  expect(document_.html).toContain('<section class="docx" data-rakazo-page="1">Two</section>');
  expect(document_.html).toContain(".docx { color: black }");
  expect(document.body.children).toHaveLength(0);
});

it("keeps a Word file's web links and drops a link that would run script", async () => {
  const { html } = await wordDocument(new Uint8Array([1]), labels);

  expect(html).toContain('<a href="https://example.com">site</a>');
  expect(html).toContain("<a>run</a>");
  expect(html).not.toContain("javascript:");
});

it("draws the thumbnails inside the document and names them without letting a word end the script", async () => {
  const { html } = await presentationDocument(new Uint8Array([1]), {
    ...labels,
    thumbnails: "</script><img src=x>",
  });

  expect(html).toContain('"pages":["Slide 1","Slide 2"]');
  expect(html).toContain("\\u003c/script>\\u003cimg src=x>");
  expect(html).not.toContain("</script><img");
  expect(html).toContain("rakazo-page:rail");
  expect(html).toContain("rakazo-page:ready");
});
