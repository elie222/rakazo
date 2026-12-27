import type { LiveThreadMessage } from "@rakazo/core";
import { expect, it } from "vitest";
import { replyChainView } from "./use-reply-chain.js";

function row(
  id: string,
  runId: string,
  fields: Partial<LiveThreadMessage> = {},
): LiveThreadMessage {
  return { id, runId, role: "bot", blocks: [{ kind: "text", text: id }], ...fields };
}

it("shows edits and only this chain's streaming runs without targeting a temporary row", () => {
  const prompt = row("prompt", "a", { role: "user" });
  const card = row("card", "a", { seq: 2 });
  const edited = { ...card, blocks: [] };
  const pages = [{ messages: [prompt, card], runIds: ["a", "b"], nextCursor: null }];
  const live = row("progress:b", "b");
  const view = replyChainView("prompt", [edited, row("progress:other", "other"), live], pages);
  expect(view.messages).toEqual([prompt, edited, live]);
  expect(view.replyId).toBe("card");
  const answer = row("answer", "b");
  expect(replyChainView("prompt", [edited, answer], pages).messages).toEqual([
    prompt,
    edited,
    answer,
  ]);
});

it("keeps a steering reply without admitting answers to another prompt as reply targets", () => {
  const parent = row("original", "a");
  const other = row("other", "b", { role: "user" });
  const reply = row("reply", "b", { role: "user", replyToMessageId: parent.id });
  const live = row("progress:b", "b");
  const answer = row("answer", "b");
  const page = { messages: [parent], runIds: [], nextCursor: null };
  const expected = { messages: [parent, reply], replyId: reply.id };
  expect(replyChainView(parent.id, [other, reply, live], [page])).toEqual(expected);
  expect(
    replyChainView(parent.id, [other, reply, answer], [{ ...page, messages: [parent, reply] }]),
  ).toEqual(expected);
});

it("shows a new reply immediately and its stream once the server confirms the source", () => {
  const parent = row("original", "a");
  const reply = row("reply", "b", { role: "user", replyToMessageId: parent.id });
  const live = row("progress:b", "b");
  const page = { messages: [parent], runIds: [], nextCursor: null };
  expect(replyChainView(parent.id, [reply], [page]).messages).toEqual([parent, reply]);
  const updated = { ...page, messages: [parent, reply], runIds: ["b"] };
  expect(replyChainView(parent.id, [reply, live], [updated])).toEqual({
    messages: [parent, reply, live],
    replyId: reply.id,
  });
});
