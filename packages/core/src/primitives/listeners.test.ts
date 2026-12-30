import { expect, it, vi } from "vitest";
import { createListeners } from "./listeners.js";

it("notifies subscribers until they unsubscribe or clear runs", () => {
  const listeners = createListeners<string>();
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = listeners.subscribe(first);
  listeners.subscribe(second);
  expect(listeners.size).toBe(2);

  listeners.emit("one");
  stopFirst();
  expect(listeners.size).toBe(1);
  listeners.emit("two");
  listeners.clear();
  listeners.emit("three");

  expect(first).toHaveBeenCalledExactlyOnceWith("one");
  expect(second).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenNthCalledWith(1, "one");
  expect(second).toHaveBeenNthCalledWith(2, "two");
  expect(listeners.size).toBe(0);
});

it("supports void listeners without arguments", () => {
  const listeners = createListeners();
  const fn = vi.fn();
  const stop = listeners.subscribe(fn);
  listeners.emit();
  stop();
  listeners.emit();
  expect(fn).toHaveBeenCalledTimes(1);
});

it("does not drop a re-registered callback when a stale unsubscribe runs again", () => {
  const listeners = createListeners<number>();
  const fn = vi.fn();
  const stopFirst = listeners.subscribe(fn);
  stopFirst();
  listeners.subscribe(fn);
  stopFirst();
  listeners.emit(42);
  expect(fn).toHaveBeenCalledExactlyOnceWith(42);
});
