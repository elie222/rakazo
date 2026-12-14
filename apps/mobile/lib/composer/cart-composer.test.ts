import type { ComposerMention } from "@rakazo/core";
import { expect, it } from "vitest";
import { cartComposer, handOffCart } from "./cart-composer";

it("uses the native send snapshot to resolve a connector chip, then appends the offer", async () => {
  let draft = "@Ari @Bo";
  const mentions: ComposerMention[] = [
    { kind: "connector", id: "connection", name: "Bo", authStatus: "connected" },
  ];
  const members = [
    { botId: "a", name: "Ari" },
    { botId: "b", name: "Bo" },
  ];
  const composer = cartComposer(
    {
      snapshot: (append) => ({
        promptText: append ? `${draft} ${append}` : draft,
        mentions,
        skill: null,
        replyQuotes: [],
        attachmentIds: [],
      }),
      addReply: (text) => {
        draft += ` ${text}`;
      },
    },
    members,
  );
  const only = await handOffCart(
    ["entry"],
    async ({ botId }) => {
      expect(botId).toBe("a");
      return [
        {
          entryId: "entry",
          messageId: "card",
          index: 0,
          item: { title: "Shoes", href: "https://shop.example/shoes", images: [] },
        },
      ];
    },
    () => composer,
  );
  expect(only).toEqual(["entry"]);
  expect(draft).toMatch(/^@Ari @Bo .*Shoes/s);
});
