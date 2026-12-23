import type { AppBootstrap, ThreadSnapshot } from "@rakazo/contracts";
import { afterEach, expect, it } from "vitest";
import { queryClient, spaceQueries } from "../query/query";
import { firstFrameThread } from "./first-frame";

const queries = spaceQueries("user", "space");
const thread = (over: Partial<ThreadSnapshot> = {}) =>
  ({ botId: "bot", threadId: "chat", messages: [], ...over }) as ThreadSnapshot;
const seed = (value: ThreadSnapshot) => ({ thread: value }) as AppBootstrap;
const bot = { id: "bot", threadId: "chat", threadStatus: "idle" };

afterEach(() => queryClient.clear());

it("prefers the chat's own cached copy over the Space's", () => {
  const cached = thread();
  queryClient.setQueryData(queries.threads.get.queryKey({ input: { botId: "bot" } }), cached);
  expect(firstFrameThread(queries, seed(thread()), bot)).toBe(cached);
});

it("skips a copy of another chat, or one from before the bot started or stopped working", () => {
  expect(firstFrameThread(queries, seed(thread({ botId: "other" })), bot)).toBeUndefined();
  expect(firstFrameThread(queries, seed(thread({ threadId: "old" })), bot)).toBeUndefined();
  expect(
    firstFrameThread(queries, seed(thread()), { ...bot, threadStatus: "running" }),
  ).toBeUndefined();
  expect(firstFrameThread(queries, seed(thread()), bot)).toBeDefined();
});
