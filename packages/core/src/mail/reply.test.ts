import { expect, it } from "vitest";
import { afterReplySent, typeReply } from "./reply.js";

it("keeps a started reply on its recipient until the draft is emptied", () => {
  const first = { address: "ada@example.com", inReplyToMessageId: "message-1" };
  const newer = { address: "grace@example.com", inReplyToMessageId: "message-2" };

  const started = typeReply({ text: "" }, "Hi", first);
  expect(typeReply(started, "Hi Ada", newer).target).toEqual(first);

  const emptied = typeReply(started, "", newer);
  expect(emptied.target).toBeUndefined();
  expect(typeReply(emptied, "Hi", newer).target).toEqual(newer);
});

it("clears only the submitted reply, preserving edits and identical drafts in another thread", () => {
  const sent = { text: "Hello" };
  expect(afterReplySent(sent, sent).text).toBe("");
  for (const draft of [{ text: "Hello again" }, { text: "Hello" }]) {
    expect(afterReplySent(draft, sent)).toBe(draft);
  }
});
