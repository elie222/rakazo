import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

const fixture = "/e2e/fixtures/markdown-diagram.html";

const flowSource = [
  "graph LR",
  "  A[Clone repo] --> B[Branch] --> C[Tests] --> D[Pull request]",
].join("\n");

async function streamUpdate(page: Page, markdown: string, streaming: boolean) {
  await page.evaluate(
    (detail) => {
      window.dispatchEvent(new CustomEvent("rk-diagram-stream-update", { detail }));
    },
    { markdown, streaming },
  );
}

async function diagramMarkup(page: Page) {
  const src = await page.getByTestId("chat-diagram").locator("img").getAttribute("src");
  return decodeURIComponent(src?.slice(src.indexOf(",") + 1) ?? "");
}

async function expectDrawn(page: Page) {
  const image = page.getByTestId("chat-diagram").locator("img");
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth))
    .toBeGreaterThan(0);
  return image;
}

test("a mermaid fence is drawn as a themed, copyable diagram in place of its code block", async ({
  page,
}, testInfo) => {
  await page.goto(fixture);
  const message = page.getByTestId("diagram-fixture");
  const image = await expectDrawn(page);

  await expect(image).toHaveAttribute("alt", "Diagram");
  await expect(image).toHaveAttribute("src", /^data:image\/svg\+xml;/);
  await expect(message.locator("pre")).toHaveCount(0);
  await expect(message.getByText("graph LR")).toHaveCount(0);
  const text = await message.innerText();
  expect(text.indexOf("Here is the contribution flow:")).toBeLessThan(
    text.indexOf("Each step runs in CI."),
  );
  const drawnText = (await diagramMarkup(page)).replace(/<[^>]+>/g, "");
  for (const label of ["Clone repo", "Branch", "Tests", "Pull request"]) {
    expect(drawnText).toContain(label);
  }
  const frame = await message.boundingBox();
  const drawn = await image.boundingBox();
  expect(drawn!.width).toBeLessThanOrEqual(frame!.width);

  await captureScreenshot(page, testInfo, "markdown-diagram-dark");

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy diagram source" }).click();
  await expect
    .poll(async () => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(flowSource);
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();

  expect(await diagramMarkup(page)).toContain('fill="#F5F5F5"');
  await page.goto(`${fixture}?theme=light`);
  await expectDrawn(page);
  expect(await diagramMarkup(page)).toContain('fill="#1C1C1C"');
  await captureScreenshot(page, testInfo, "markdown-diagram-light");

  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await expect.poll(() => diagramMarkup(page)).toContain('fill="#F5F5F5"');
});

test("a wide diagram scrolls on a phone instead of shrinking its text away", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture}?case=wide`);
  const image = await expectDrawn(page);
  const natural = await image.evaluate((node: HTMLImageElement) => node.width && node.naturalWidth);
  const shown = (await image.boundingBox())!.width;
  expect(shown).toBeGreaterThanOrEqual(Math.floor(natural * 0.8) - 1);
  const card = page.getByTestId("chat-diagram");
  expect(await card.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await captureScreenshot(page, testInfo, "markdown-diagram-wide-phone");
});

test("a text fence reads as wrapped prose beside a scrolling code fence", async ({
  page,
}, testInfo) => {
  await page.goto(`${fixture}?case=prose`);
  const message = page.getByTestId("diagram-fixture");
  const fences = message.locator("pre");
  await expect(fences).toHaveCount(2);

  const metrics = await fences.evaluateAll((blocks) =>
    blocks.map((block) => ({ scrollWidth: block.scrollWidth, clientWidth: block.clientWidth })),
  );
  // The email draft wraps to the card's width; the TypeScript line scrolls sideways.
  expect(metrics[0]!.scrollWidth).toBeLessThanOrEqual(metrics[0]!.clientWidth);
  expect(metrics[1]!.scrollWidth).toBeGreaterThan(metrics[1]!.clientWidth);

  const fonts = await message.evaluate((root) => {
    const codes = root.querySelectorAll("pre code");
    return [codes[0]!, codes[1]!, root.querySelector("p")!].map(
      (element) => getComputedStyle(element).fontFamily,
    );
  });
  expect(fonts[0]).toBe(fonts[2]);
  expect(fonts[1]).not.toBe(fonts[2]);

  // Prose lines take their own direction (a right-to-left draft aligns right); code stays LTR.
  const bidi = await fences.evaluateAll((blocks) =>
    blocks.map((block) => [getComputedStyle(block).unicodeBidi, getComputedStyle(block).direction]),
  );
  expect(bidi[0]).toEqual(["plaintext", "ltr"]);
  expect(bidi[1]).toEqual(["isolate", "ltr"]);

  await captureScreenshot(page, testInfo, "markdown-prose-fence");

  // A mixed draft: the English line starts at the left edge, the Hebrew line at the right
  // edge with its trailing period on its left, as a right-to-left reader expects.
  await streamUpdate(page, "```text\nHello there.\nשלום עולם.\n```", false);
  const prose = message.locator("pre");
  await expect(prose).toHaveCount(1);
  await expect(prose).toContainText("שלום");
  const layout = await prose.evaluate((pre) => {
    const code = pre.querySelector("code")!;
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    const rect = (needle: string, offset = 0, length = needle.length) => {
      for (const node of nodes) {
        const at = node.data.indexOf(needle);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at + offset);
        range.setEnd(node, at + offset + length);
        return range.getBoundingClientRect();
      }
      throw new Error(`missing ${needle}`);
    };
    const box = pre.getBoundingClientRect();
    const style = getComputedStyle(pre);
    const english = rect("Hello there.");
    const hebrew = rect("שלום עולם.");
    return {
      contentLeft: box.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
      contentRight: box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth),
      englishLeft: english.left,
      hebrewRight: hebrew.right,
      firstLetterLeft: rect("שלום עולם.", 0, 1).left,
      periodRight: rect("שלום עולם.", "שלום עולם".length, 1).right,
    };
  });
  expect(Math.abs(layout.englishLeft - layout.contentLeft)).toBeLessThan(2);
  expect(Math.abs(layout.hebrewRight - layout.contentRight)).toBeLessThan(2);
  expect(layout.periodRight).toBeLessThanOrEqual(layout.firstLetterLeft);
});

async function openBidiFixture(page: Page) {
  await page.goto(`${fixture}?case=plain`);
  const message = page.getByTestId("diagram-fixture");
  await expect(message.locator("pre")).toContainText("const ok");
  await message.evaluate((bubble) => bubble.setAttribute("dir", "auto"));
  return message;
}

test("mixed paragraphs follow each block's direction while streaming and finished", async ({
  page,
}, testInfo) => {
  const message = await openBidiFixture(page);
  const arabic = "تعمل Typography engines مع النص المختلط.";
  const markdown = [
    "English introduction with العربية.",
    "",
    arabic,
    "",
    "English before a line break.",
    "السطر التالي من نفس الفقرة.",
    "",
    "English and 中文 still read from the left.",
  ].join("\n");

  for (const streaming of [true, false]) {
    await streamUpdate(page, markdown, streaming);
    await expect(message.getByText("English and 中文 still read from the left.")).toBeVisible();
    await expect(message.locator(".rk-chat-markdown-streaming")).toHaveCount(streaming ? 1 : 0);
    const layout = await message.locator(".rk-chat-markdown").evaluate((body, arabicText) => {
      function rect(text: string, offset = 0, length = text.length) {
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const start = node.textContent?.indexOf(text) ?? -1;
          if (start < 0) continue;
          const range = document.createRange();
          range.setStart(node, start + offset);
          range.setEnd(node, start + offset + length);
          return range.getBoundingClientRect();
        }
        throw new Error(`Missing ${text}`);
      }
      return {
        left: body.getBoundingClientRect().left,
        right:
          body.getBoundingClientRect().right -
          Number.parseFloat(getComputedStyle(body).paddingRight),
        englishLeft: rect("English introduction").left,
        arabicRight: rect(arabicText, 0, 1).right,
        firstLetterLeft: rect(arabicText, 0, 1).left,
        periodRight: rect(arabicText, arabicText.length - 1, 1).right,
        breakLineLeft: rect("السطر التالي من نفس الفقرة.").left,
        controlLeft: rect("English and 中文").left,
      };
    }, arabic);
    expect(Math.abs(layout.englishLeft - layout.left)).toBeLessThan(2);
    expect(Math.abs(layout.arabicRight - layout.right)).toBeLessThan(2);
    expect(layout.periodRight).toBeLessThan(layout.firstLetterLeft);
    expect(Math.abs(layout.breakLineLeft - layout.left)).toBeLessThan(2);
    expect(Math.abs(layout.controlLeft - layout.left)).toBeLessThan(2);
  }
  await captureScreenshot(page, testInfo, "markdown-bidirectional-reply");
});

test("mixed lists and quotes align markers and borders to their opening block", async ({
  page,
}) => {
  const message = await openBidiFixture(page);
  const markdown = [
    "English intro.",
    "",
    "- عنصر عربي.",
    "  - عنصر فرعي.",
    "- English item.",
    "",
    "1. English first.",
    "",
    "2. عنصر عربي ثانٍ.",
    "",
    "   English continuation.",
    "",
    "> اقتباس عربي.",
    ">",
    "> English inside the quote.",
    "",
    "> ```sh",
    "> npm install",
    "> ```",
    ">",
    "> اقتباس بعد الكود.",
  ].join("\n");

  await streamUpdate(page, markdown, false);
  await expect(message.getByText("اقتباس بعد الكود.")).toBeVisible();
  const layout = await message.locator(".rk-chat-markdown").evaluate((body) => {
    function element(selector: string) {
      const match = body.querySelector(selector);
      if (!match) throw new Error(`Missing ${selector}`);
      return match;
    }
    function rect(text: string) {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent?.indexOf(text) ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        return range.getBoundingClientRect();
      }
      throw new Error(`Missing ${text}`);
    }
    const tight = element(":scope > ul");
    const loose = element(":scope > ol");
    const quotes = [...body.querySelectorAll(":scope > blockquote")];
    const arabicQuote = quotes[0]!;
    const codeFirstQuote = quotes[1]!;
    return {
      tightInset: tight.getBoundingClientRect().right - rect("عنصر عربي.").right,
      nestedInset: rect("عنصر عربي.").right - rect("عنصر فرعي.").right,
      englishItemInset: rect("English item.").left - tight.getBoundingClientRect().left,
      looseInset: loose.getBoundingClientRect().right - rect("عنصر عربي ثانٍ.").right,
      listDirections: [
        ":scope > ul > li:first-child",
        ":scope > ul > li:nth-child(2)",
        ":scope > ol > li:nth-child(2)",
        ":scope > ol > li:nth-child(2) > p:nth-child(2)",
      ].map((selector) => getComputedStyle(element(selector)).direction),
      arabicQuoteBorders: [
        getComputedStyle(arabicQuote).borderLeftWidth,
        getComputedStyle(arabicQuote).borderRightWidth,
      ],
      codeFirstQuoteBorders: [
        getComputedStyle(codeFirstQuote).borderLeftWidth,
        getComputedStyle(codeFirstQuote).borderRightWidth,
      ],
      quotedEnglishLeft: rect("English inside the quote.").left,
      quoteLeft: arabicQuote.getBoundingClientRect().left,
    };
  });
  expect(layout.listDirections).toEqual(["rtl", "ltr", "rtl", "ltr"]);
  for (const inset of [
    layout.tightInset,
    layout.nestedInset,
    layout.englishItemInset,
    layout.looseInset,
  ]) {
    expect(inset).toBeGreaterThan(10);
  }
  expect(layout.arabicQuoteBorders).toEqual(["0px", "3px"]);
  expect(layout.codeFirstQuoteBorders).toEqual(["3px", "0px"]);
  expect(Math.abs(layout.quotedEnglishLeft - layout.quoteLeft)).toBeLessThan(2);
});

test("leading inline code and math stay LTR without forcing Arabic prose LTR", async ({ page }) => {
  const message = await openBidiFixture(page);
  const markdown = [
    "English intro.",
    "",
    "`npm install` لتثبيت الحزم.",
    "",
    "$x + y$ يساوي الصفر.",
  ].join("\n");

  await streamUpdate(page, markdown, false);
  await expect(message.getByText("يساوي الصفر.")).toBeVisible();
  const layout = await message.locator(".rk-chat-markdown").evaluate((body) => {
    function rect(text: string) {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent?.indexOf(text) ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        return range.getBoundingClientRect();
      }
      throw new Error(`Missing ${text}`);
    }
    const paragraphs = body.querySelectorAll(":scope > p");
    const code = paragraphs[1]!.querySelector("code")!;
    const math = paragraphs[2]!.querySelector("span[dir]")!;
    return {
      codeDirections: [
        getComputedStyle(paragraphs[1]!).direction,
        getComputedStyle(code).direction,
      ],
      mathDirections: [
        getComputedStyle(paragraphs[2]!).direction,
        getComputedStyle(math).direction,
      ],
      codeLeft: code.getBoundingClientRect().left,
      arabicAfterCodeRight: rect("لتثبيت الحزم.").right,
      mathLeft: math.getBoundingClientRect().left,
      arabicAfterMathRight: rect("يساوي الصفر.").right,
    };
  });
  expect(layout.codeDirections).toEqual(["rtl", "ltr"]);
  expect(layout.mathDirections).toEqual(["rtl", "ltr"]);
  expect(layout.arabicAfterCodeRight).toBeLessThan(layout.codeLeft);
  expect(layout.arabicAfterMathRight).toBeLessThan(layout.mathLeft);
});

test("Mermaid loads only for a message with a diagram", async ({ page }) => {
  // The library itself, not this package's own mermaid*.ts modules or the fixture.
  const libraryRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/mermaid/i.test(path) && !/chat-ui\/src\/|e2e\/fixtures\//.test(path)) {
      libraryRequests.push(path);
    }
  });
  await page.goto(`${fixture}?case=plain`);
  await expect(page.getByTestId("diagram-fixture").locator("pre")).toContainText("const ok");
  expect(libraryRequests).toEqual([]);

  await streamUpdate(page, `\`\`\`mermaid\n${flowSource}\n\`\`\``, false);
  await expectDrawn(page);
  expect(libraryRequests.length).toBeGreaterThan(0);
});
