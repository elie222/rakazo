// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { findQuotedRange } from "./quote-range";

let row: HTMLDivElement;

beforeEach(() => {
  row = document.createElement("div");
  row.dataset.messageId = "m1";
  document.body.append(row);
});

afterEach(() => row.remove());

/** A row holding a reply preview, then the message's quotable body. */
function render(body: string, id = "m1", preview = "") {
  row.innerHTML = `<button data-testid="reply-parent-preview">${preview}</button><div data-quote-message-id="${id}">${body}</div>`;
}

const found = (quote: string, id = "m1") => findQuotedRange(row, id, quote);

it("finds a passage in plain text", () => {
  render("<p>the launch moves to friday, probably</p>");
  const range = found("moves to friday");
  expect(range?.toString()).toBe("moves to friday");
});

it("finds a passage that runs across bold, code and a link", () => {
  render(
    '<p>the <strong>launch</strong> moves to <code>friday</code> per <a href="https://example.test">the plan</a>, ok</p>',
  );
  const range = found("launch moves to friday per the plan");
  expect(range?.toString()).toBe("launch moves to friday per the plan");
  expect(range?.startContainer.parentElement?.tagName).toBe("STRONG");
  expect(range?.endContainer.parentElement?.tagName).toBe("A");
});

it("ignores whitespace differences between the quote and the rendered text", () => {
  render("<p>the launch   moves\n to friday</p><p>second   paragraph</p>");
  expect(found("the launch moves to friday")?.toString()).toBe("the launch   moves\n to friday");
  // A selection across paragraphs carries line breaks the rendered nodes do not have.
  expect(found("to friday\n\nsecond paragraph")?.toString()).toContain("second   paragraph");
  expect(found("  second\tparagraph ")?.toString()).toBe("second   paragraph");
});

it("takes a passage across paragraphs before the same words later on one line", () => {
  render("<p>first</p><p>second</p><p>first second</p>");
  const range = found("first\nsecond");
  expect(range?.startContainer.parentElement).toBe(row.querySelector("p:nth-child(1)"));
  expect(range?.endContainer.parentElement).toBe(row.querySelector("p:nth-child(2)"));
});

it("returns null when the passage is not in the message", () => {
  render("<p>the launch moves to friday</p>");
  expect(found("moves to monday")).toBeNull();
  expect(found("   ")).toBeNull();
});

it("never matches the reply preview, or another message's body", () => {
  render("<p>the launch</p>", "m1", "only in the preview");
  expect(found("only in the preview")).toBeNull();
  expect(found("the launch", "m2")).toBeNull();
});

it("searches the body of the message asked for when a row holds several", () => {
  row.innerHTML =
    '<div data-quote-message-id="a"><p>same words</p></div><div data-quote-message-id="b"><p>same words</p></div>';
  const range = found("same words", "b");
  expect(range?.startContainer.parentElement?.closest("[data-quote-message-id]")).toBe(
    row.children[1],
  );
});

it("skips text a reader cannot see", () => {
  render('<p>visible <span aria-hidden="true">hidden</span> words</p>');
  expect(found("hidden")).toBeNull();
  expect(found("visible words")?.toString()).toBe("visible hidden words");
});
