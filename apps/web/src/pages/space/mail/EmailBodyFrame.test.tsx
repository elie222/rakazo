// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { EmailBodyFrame } from "./EmailBodyFrame";

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

function renderedText(text: string): Element {
  const frame = parse(renderToStaticMarkup(<EmailBodyFrame text={text} title="Email" />));
  const srcDoc = frame.querySelector("iframe")!.getAttribute("srcdoc")!;
  return parse(srcDoc).querySelector(".plain")!;
}

it.each([
  ["Confirm: <https://example.com/verify?t=abc>.", ["https://example.com/verify?t=abc"]],
  ['Open "https://example.com/start".', ["https://example.com/start"]],
  [
    "Read https://en.wikipedia.org/wiki/Mercury_(planet).",
    ["https://en.wikipedia.org/wiki/Mercury_(planet)"],
  ],
  ["See https://example.com/?a=1&b=2", ["https://example.com/?a=1&b=2"]],
  ['Search https://example.com/?q="a" now', ['https://example.com/?q="a"']],
  ['<img src="x" onerror="alert(1)"> & <b>bold</b>', []],
  ["someone@example.com, mailto:someone@example.com or [Plan](page:pg_1)", []],
])("shows %s as written and links only its web addresses", (text, hrefs) => {
  const body = renderedText(text);

  expect(body.textContent).toBe(text);
  expect([...body.querySelectorAll("*")].map((element) => element.getAttribute("href"))).toEqual(
    hrefs,
  );
});
