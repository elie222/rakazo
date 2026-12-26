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

it("follows a fresh reply before history refreshes and excludes unrelated sends", () => {
  const parent = row("original", "a");
  const reply = row("reply", "b", { role: "user", replyToMessageId: parent.id });
  const live = row("progress:b", "b");
  const view = replyChainView(
    parent.id,
    [row("other", "a", { role: "user" }), reply, live],
    [{ messages: [parent], runIds: [], nextCursor: null }],
  );
  expect(view).toEqual({ messages: [parent, reply, live], replyId: "reply" });
});
