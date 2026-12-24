import { expect, it } from "vitest";
import { fitTextPage, SERIALIZED_PAGE_LIMIT } from "./text-page.js";

it.each(["😀", "😀abc"])(
  "fits a whole emoji when an escaped half would exceed the page limit in %s",
  (text) => {
    const padding = "a".repeat(SERIALIZED_PAGE_LIMIT - JSON.stringify("😀").length);
    const page = fitTextPage(text, 0, (prefix) => padding + prefix);
    expect(page?.slice(padding.length)).toBe("😀");
  },
);
