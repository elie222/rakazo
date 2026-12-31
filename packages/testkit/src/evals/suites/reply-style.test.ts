import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Evidence } from "../cases.js";
import { loadReplyStyleCases, REPLY_STYLE_EVAL_CASES, visibleReplies } from "./reply-style.js";

const observe = (messages: string[]) =>
  REPLY_STYLE_EVAL_CASES[0]!.observe!({ text: messages.join("\n"), messages } as Evidence);

describe("reply-style suite", () => {
  it("judges each non-empty chat message as its own bubble", () => {
    expect(visibleReplies({ text: "a\nb", messages: ["On it.", "", " Morning. "] })).toEqual([
      "On it.",
      "Morning.",
    ]);
    expect(visibleReplies({ text: "Only reply." })).toEqual(["Only reply."]);
  });

  it("records layout without deciding it", () => {
    expect(observe(["# Plan\n\nPost daily.", "Want a draft?"])).toMatchObject({
      "several-messages": true,
      headings: true,
      "message-over-600-chars": false,
    });
    expect(observe(["Post your mornings: shaping, the oven door.".repeat(20)])).toMatchObject({
      "several-messages": false,
      headings: false,
      "message-over-600-chars": true,
    });
  });

  it("does not count a bold opening sentence as a heading, only a bold label", () => {
    expect(observe(["**Yes, it works.**\n\nIt runs on the new build."])).toMatchObject({
      headings: false,
    });
    expect(observe(["**Options:**\n\nOne.\nTwo."])).toMatchObject({ headings: true });
    expect(observe(["**Next steps**\n\nOne.\nTwo."])).toMatchObject({ headings: true });
  });

  it("shows the judge the pages a run saved", () => {
    const evidence = {
      text: "It's on a page.",
      messages: ["It's on a page."],
      pages: [{ title: "Dinners", currentVersion: 1, source: "<Page />" }],
    } as unknown as Evidence;
    expect(REPLY_STYLE_EVAL_CASES[0]!.observe!(evidence)).toMatchObject({ page: true });
    expect(REPLY_STYLE_EVAL_CASES[0]!.judge!(evidence)).toMatchObject({
      evidence: [{ pages: [{ title: "Dinners", content: "<Page />" }] }],
    });
  });

  it("reads cases kept outside the repo", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "reply-style-")), "cases.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({
        id: "reply-style-file-example",
        purpose: "Example",
        chat: [{ role: "user", text: "hi" }],
        ask: "how are you?",
        need: "Answers briefly.",
      })}\n`,
    );
    const [loaded] = loadReplyStyleCases(file);
    expect(loaded!.history?.messages.map((message) => message.text)).toEqual(["hi"]);
    expect(loaded!.steps).toEqual([{ ask: "how are you?" }]);
    writeFileSync(file, `${JSON.stringify({ id: "bad", purpose: "x", ask: "y", need: "z" })}\n`);
    expect(() => loadReplyStyleCases(file)).toThrow();
  });
});
