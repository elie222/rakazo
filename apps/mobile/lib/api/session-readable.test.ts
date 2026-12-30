import type { AppStateStatus } from "react-native";
import { beforeEach, expect, it } from "vitest";
import { untilSessionReadable } from "./session-readable";

const listeners = new Set<(state: AppStateStatus) => void>();
const subscribe = (listener: (state: AppStateStatus) => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const change = (state: AppStateStatus) => {
  for (const listener of listeners) listener(state);
};
const background = () => "background" as const;

beforeEach(() => listeners.clear());

it("starts at once in the background when the saved session can be read", async () => {
  await untilSessionReadable(async () => true, background, subscribe);
  expect(listeners.size).toBe(0);
});

it("holds a launch on a locked phone until the app is on screen", async () => {
  let started = false;
  const start = untilSessionReadable(async () => false, background, subscribe).then(() => {
    started = true;
  });
  change("inactive");
  await new Promise((resolve) => setImmediate(resolve));
  expect(started).toBe(false);
  change("active");
  await start;
  expect(listeners.size).toBe(0);
});
