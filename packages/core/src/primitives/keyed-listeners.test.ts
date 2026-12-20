import { expect, it, vi } from "vitest";
import { createKeyedListeners } from "./keyed-listeners.js";

it("reaches only the listeners of the key, until they unsubscribe", () => {
  const channel = createKeyedListeners<string>();
  const mine = vi.fn();
  const other = vi.fn();
  const stop = channel.subscribe("bot:a", mine);
  channel.subscribe("bot:b", other);
  channel.emit("bot:a", "Plan lunch");
  stop();
  channel.emit("bot:a", "again");
  expect(mine).toHaveBeenCalledTimes(1);
  expect(mine).toHaveBeenCalledWith("Plan lunch");
  expect(other).not.toHaveBeenCalled();
});

it("does not drop a newer listener when a stale unsubscribe runs again", () => {
  const channel = createKeyedListeners<string>();
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = channel.subscribe("bot:a", first);
  stopFirst();
  channel.subscribe("bot:a", second);
  stopFirst();
  channel.emit("bot:a", "hello");
  expect(second).toHaveBeenCalledExactlyOnceWith("hello");
});

it("ignores stale cleanup when a peer keeps the set alive and the callback is reused", () => {
  const channel = createKeyedListeners<string>();
  const first = vi.fn();
  channel.subscribe("bot:a", vi.fn());
  const stopFirst = channel.subscribe("bot:a", first);
  stopFirst();
  channel.subscribe("bot:a", first);
  stopFirst();
  channel.emit("bot:a", "hello");
  expect(first).toHaveBeenCalledExactlyOnceWith("hello");
});
