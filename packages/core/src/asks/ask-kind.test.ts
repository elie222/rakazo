import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { askDetailIsMarkdown } from "./ask-kind.js";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

function question(detail: string, extra: Partial<AskBlock> = {}): AskBlock {
  return { kind: "ask", text: "Which?", detail, detailFormat: "text", status: "pending", ...extra };
}

describe("askDetailIsMarkdown", () => {
  it.each([
    ["emphasis", "**Sender verified:** SPF passes."],
    ["emphasis around italic", "**Sender verified *today* only**"],
    ["italic with asterisks", "This is *important*."],
    ["italic with underscores", "Please _confirm_ this."],
    ["inline code", "Run `pnpm test` first."],
    ["a bullet list", "- Delete it\n- Keep it"],
    ["a numbered list", "1. Delete it\n2. Keep it"],
    ["a heading", "## Today\nOne newsletter."],
  ])("draws a question's detail as Markdown when it holds %s", (_kind, detail) => {
    expect(askDetailIsMarkdown(question(detail))).toBe(true);
  });

  it.each([
    ["a draft", "Thanks Sam, Tuesday at 2 pm works for me."],
    ["an address with underscores", "See https://example.test/file_name_v2 for the list."],
    ["a name with double underscores", "Run the __init__ method on file_name_v2."],
    ["spaced asterisks", "2 ** 3 is 8."],
    ["a decimal", "Price: 1.50 each."],
  ])("keeps a question's detail as written when it has none, as in %s", (_kind, detail) => {
    expect(askDetailIsMarkdown(question(detail))).toBe(false);
  });

  it("reads a detail saved before details carried a format the same way", () => {
    expect(askDetailIsMarkdown(question("- Delete it", { detailFormat: undefined }))).toBe(true);
    expect(askDetailIsMarkdown(question("Thanks Sam.", { detailFormat: undefined }))).toBe(false);
  });

  it("never renders a command, an approval's detail or a protected input", () => {
    expect(askDetailIsMarkdown(question("**rm** -rf", { detailFormat: "code" }))).toBe(false);
    expect(
      askDetailIsMarkdown(question("**To:** ana@example.test", { approvalEffectId: "effect-1" })),
    ).toBe(false);
    expect(askDetailIsMarkdown(question("The **code**", { input: "secret" }))).toBe(false);
    expect(askDetailIsMarkdown({ kind: "text", text: "**Not a card**" })).toBe(false);
  });
});
