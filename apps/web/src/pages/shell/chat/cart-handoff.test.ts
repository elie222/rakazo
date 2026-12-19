import type { CartItem } from "@rakazo/contracts";
import { THREAD_MESSAGE_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import type { CartComposer } from "../../../lib/composer/cart-composer";
import { handOffCart } from "./cart-handoff";

function entry(index: number, entryId: string, title: string): CartItem {
  return {
    messageId: "card",
    index,
    entryId,
    item: { title, href: `https://shop.example.test/${index}`, images: [] },
  };
}
const mug = entry(0, "add-1", "Mug");
const cup = entry(1, "add-2", "Cup");

function setup() {
  const rpc = {
    cart: vi.fn(async () => [mug, cup]),
    clearCart: vi.fn(async () => ({ ok: true as const })),
  };
  const composer: CartComposer = {
    draftKey: "bot:assistant:t",
    text: "Please",
    mentions: [],
    append: vi.fn(),
  };
  const input = { botId: "assistant", expectedThreadId: "t" };
  const options = {
    input,
    shown: [mug, cup],
    rpc,
    receiver: (): CartComposer | null => composer,
    cancelled: () => false,
    close: vi.fn(),
  };
  return { composer, ...options };
}

it("hands off only the shown selections still present, with their fresh listing details", async () => {
  const options = setup();
  options.rpc.cart.mockResolvedValue([
    entry(0, "new-add", "Mug"),
    entry(1, cup.entryId, "Updated cup"),
  ]);
  await handOffCart(options);
  expect(options.composer.append).toHaveBeenCalledWith(expect.stringContaining("Updated cup"));
  expect(options.composer.append).not.toHaveBeenCalledWith(expect.stringContaining("Mug"));
  expect(options.rpc.clearCart).toHaveBeenCalledWith({ ...options.input, only: [cup.entryId] });
});

it("does not clear if the matching composer disappears during the checkout read", async () => {
  const options = setup();
  options.rpc.cart.mockImplementation(async () => {
    options.receiver = () => null;
    return [mug];
  });
  await expect(handOffCart({ ...options, receiver: () => options.receiver() })).rejects.toThrow();
  expect(options.rpc.clearCart).not.toHaveBeenCalled();
  expect(options.composer.append).not.toHaveBeenCalled();
});

it("never appends a checkout that would overflow the actual draft", async () => {
  const options = setup();
  options.composer.text = "x".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH - 5);
  await expect(handOffCart(options)).rejects.toThrow();
  expect(options.composer.append).not.toHaveBeenCalled();
  expect(options.rpc.clearCart).not.toHaveBeenCalled();
});

it("leaves the composer and cart alone when checkout was cancelled during the read", async () => {
  const options = setup();
  let cancelled = false;
  options.rpc.cart.mockImplementation(async () => {
    cancelled = true;
    return [mug];
  });
  await handOffCart({ ...options, cancelled: () => cancelled });
  expect(options.composer.append).not.toHaveBeenCalled();
  expect(options.close).not.toHaveBeenCalled();
  expect(options.rpc.clearCart).not.toHaveBeenCalled();
});

it("requires one group recipient, even after appending the listing text", async () => {
  const { composer, ...options } = setup();
  const members = [
    { botId: "a", name: "Ada" },
    { botId: "b", name: "Bob" },
  ];
  composer.groupMembers = members;
  const input = { groupId: "team", expectedThreadId: "t" };
  await expect(handOffCart({ ...options, input })).rejects.toThrow();
  expect(options.rpc.cart).not.toHaveBeenCalled();

  composer.text = "@Ada";
  options.rpc.cart.mockResolvedValueOnce([entry(0, mug.entryId, "Shopping with @Bob")]);
  await expect(handOffCart({ ...options, input })).rejects.toThrow();
  expect(options.rpc.clearCart).not.toHaveBeenCalled();
  await handOffCart({ ...options, input });
  expect(options.rpc.cart).toHaveBeenCalledWith({ ...input, checkout: { botId: "a" } });
  expect(options.rpc.clearCart).toHaveBeenCalledOnce();
});
